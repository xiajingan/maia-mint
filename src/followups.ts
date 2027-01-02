import { and, eq, isNotNull } from "drizzle-orm";
import { Check } from "typebox/value";
import type { Static } from "typebox";
import { digest } from "../application/wecom-install-records.js";
import type { Subject } from "../contracts/index.js";
import { MudError } from "../domain/errors.js";
import type { SecretRecord } from "../domain/wecom.js";
import type { ManagementDeps, Registration } from "./execution-management.js";
import { entries, lines, policies, receipts, todos } from "./followup-tables.js";
import {
  FollowupTemplate,
  Fields,
  Grant,
  Page,
  Redemption,
  type Authorization,
  type FormInput,
  type PageScope,
} from "./followup-contracts.js";
import { createLifecycle, lockTask, settlement, type Receipt, type Tx } from "./followup-lifecycle.js";
import { failedTargets } from "./execution-progress.js";
import { focusSources, mapFollowup, submission, validatePhaseRules } from "./template-operations.js";
import { validateTemplateSnapshot } from "./execution-template.js";

type Account = Parameters<ManagementDeps["recipients"]>[0];
type Access = (actor: Subject, accountId: string) => Promise<Account>;
type Entry = typeof entries.$inferSelect;
type CurrentForm = Extract<
  Awaited<ReturnType<typeof import("../application/execution-session.js").currentExecution>>,
  { form: unknown }
>["form"];
const purpose = (tenantId: string, todoId: string, lineId: string, revision: number) =>
  ["mint:followup", tenantId, todoId, lineId, revision].join(":");

// An unstarted target may have adopted a new publication without a main
// action. Neither an old revision nor a manual-to-automatic switch is valid.
function compatibleForm(registered: CurrentForm["template"], current: CurrentForm["template"]) {
  return current.templateId === registered.templateId &&
    current.templateVersion >= registered.templateVersion &&
    (current.mode === registered.mode ||
      (current.mode === "manual" && current.templateVersion > registered.templateVersion));
}

export function createFollowups(
  d: ManagementDeps,
  open: (row: typeof todos.$inferSelect) => Promise<Registration>,
) {
  const { db, records, stem } = d;
  const lifecycle = createLifecycle(d, receiptBody);
  let access: Access | undefined;
  async function account(actor: Subject, s: Registration) {
    if (!access) throw new MudError("UNAVAILABLE");
    if (
      actor.userId !== s.ownerUserId ||
      actor.userId !== s.actorUserId ||
      actor.tenantId !== s.tenantId ||
      s.ownerWorkspaceId !== actor.tenantId ||
      !("purpose" in s.template)
    )
      throw new MudError("FORBIDDEN");
    const a = await access(actor, s.accountId);
    if (
      a.bindingVersion !== s.bindingVersion ||
      a.terminalId !== s.terminalId ||
      a.instanceId !== s.instanceId ||
      a.ownerUserId !== actor.userId ||
      a.tenantId !== s.tenantId ||
      a.accountId !== s.accountId
    )
      throw new MudError("FORBIDDEN");
    return a;
  }
  async function cancellationScope(actor: Subject, taskId: string) {
    const [row] = await db
      .select({ todo: todos })
      .from(policies)
      .innerJoin(todos, eq(todos.todoId, policies.todoId))
      .where(
        and(
          eq(policies.taskId, BigInt(taskId)),
          eq(policies.tenantId, BigInt(actor.tenantId)),
          eq(policies.ownerId, BigInt(actor.userId)),
        ),
      );
    if (!row) throw new MudError("NOT_FOUND");
    await account(actor, await open(row.todo));
    return row.todo.todoId;
  }
  async function context(page: PageScope, executionId: string, authorized?: CurrentForm) {
    if (!Check(Page, page)) throw new MudError("FORBIDDEN");
    const [row] = await db
      .select({ todo: todos, lineId: lines.lineId })
      .from(lines)
      .innerJoin(todos, eq(todos.todoId, lines.todoId))
      .innerJoin(policies, eq(policies.todoId, todos.todoId))
      .where(
        and(
          eq(lines.executionId, BigInt(executionId)),
          eq(policies.tenantId, BigInt(page.tenantId)),
          eq(policies.ownerId, BigInt(page.ownerUserId)),
          eq(todos.accountId, BigInt(page.accountId)),
        ),
      );
    if (!row) throw new MudError("NOT_FOUND");
    const s = await open(row.todo);
    const target = s.targets.find((t) => t.targetLineId === String(row.lineId));
    if (
      !target ||
      !("purpose" in s.template) ||
      page.instanceId !== s.instanceId ||
      page.bindingVersion !== s.bindingVersion ||
      (page.host === "sidebar" ? page.recipientRef !== target.recipientRef : page.recipientRef !== undefined)
    )
      throw new MudError("FORBIDDEN");
    const actor = { tenantId: page.tenantId, userId: page.ownerUserId };
    const a = await account(actor, s);
    // 仅同一次服务端 current 请求可复用 Stem 的实时授权，不能跨轮询缓存，也不接收浏览器证明。
    if (authorized) {
      if (
        !authorized.enabled ||
        authorized.executionId !== executionId ||
        authorized.taskId !== s.taskId ||
        authorized.todoId !== s.todoId ||
        authorized.targetLineId !== target.targetLineId ||
        authorized.recipientRef !== target.recipientRef ||
        !compatibleForm(s.template, authorized.template)
      )
        throw new MudError("FORBIDDEN");
    }
    return { s, template: s.template, target, actor, a };
  }
  async function verifyRead({ s, actor, target, a }: Awaited<ReturnType<typeof context>>) {
    if (!("purpose" in s.template) || s.template.mode !== "manual" || s.template.focusPages)
      throw new MudError("FORBIDDEN");
    const asset = await d.assets.resolveManualStarted(actor, {
      id: s.template.templateId,
      version: s.template.templateVersion,
    });
    if (asset?.definition.purpose !== "customer_followup" || asset.manifestDigest !== s.template.manifestDigest)
      throw new MudError("FORBIDDEN");
    const [current] = await d.recipients(a, [target.targetId]);
    if (current?.recipientRef !== target.recipientRef) throw new MudError("FORBIDDEN");
  }
  async function decrypt(row: Entry) {
    return records.openRecord<Static<typeof Fields>>(
      row.fields,
      purpose(String(row.tenantId), String(row.todoId), String(row.lineId), row.revision),
      Fields,
    );
  }
  async function receiptBody(row: Receipt) {
    const body = settlement(row);
    if (row.receipt !== "followup.saved") return body;
    // Recovery can only reuse this exact draft revision. Never send a later
    // edit, a submitted record or data removed on cancellation/expiry.
    const [draft] = await db.select().from(entries).where(and(
      eq(entries.tenantId, row.tenantId), eq(entries.todoId, row.todoId),
      eq(entries.lineId, row.lineId), eq(entries.revision, row.recordRevision),
    ));
    if (!draft || draft.submittedAt !== null) return body;
    const { notes, needsFollowUp, advance } = await decrypt(draft);
    if (!advance) return body;
    return { ...body, values: {
      ...(advance.notes && { [advance.notes]: notes }),
      ...(advance.needsFollowUp && { [advance.needsFollowUp]: needsFollowUp }),
    } };
  }
  async function read(page: PageScope, executionId: string, authorized?: CurrentForm) {
    const checked = await context(page, executionId, authorized);
    if (!authorized) await verifyRead(checked);
    const { s, target, actor } = checked;
    const result = await db.transaction(async (tx) => {
      const row = await lockTask(tx, BigInt(s.todoId));
      if (row.finished || (await failedTargets(tx,row)).some(f => String(f.lineId) === target.targetLineId)) return null;
      const [entry] = await tx
        .select()
        .from(entries)
        .where(
          and(
            eq(entries.todoId, row.todoId),
            eq(entries.lineId, BigInt(target.targetLineId)),
            eq(entries.authorId, BigInt(page.ownerUserId)),
          ),
        )
        .for("update");
      if (entry?.submittedAt != null) return null;
      return entry;
    });
    if (result === null) throw new MudError("CONFLICT");
    const { notes, needsFollowUp } = result ? await decrypt(result) : { notes: "", needsFollowUp: false };
    await account(actor, s);
    if ("expiresAt" in s && s.expiresAt !== undefined && s.expiresAt <= Date.now())
      throw new MudError("CONFLICT");
    return {
      recordRevision: result?.revision ?? 0,
      notes, needsFollowUp,
      ...("expiresAt" in s && { expiresAt: s.expiresAt }),
    };
  }
  async function results(actor: Subject, s: Registration) {
    const a = await account(actor, s);
    const rows = await db
      .select()
      .from(entries)
      .where(
        and(
          eq(entries.tenantId, BigInt(actor.tenantId)),
          eq(entries.todoId, BigInt(s.todoId)),
          eq(entries.accountId, BigInt(s.accountId)),
          eq(entries.authorId, BigInt(actor.userId)),
          isNotNull(entries.submittedAt),
        ),
      )
      .limit(32);
    const results = new Map<string, Static<typeof Fields> & { submittedAt: number }>();
    if (!rows.length) return results;
    const active = await d.recipients(
      a,
      s.targets.map((t) => t.targetId),
    );
    for (const row of rows) {
      const line = String(row.lineId);
      const target = s.targets.find((t) => t.targetLineId === line);
      if (
        !target ||
        !active.some((t) => t.targetId === target.targetId && t.recipientRef === target.recipientRef)
      )
        throw new MudError("FORBIDDEN");
      results.set(line, { ...(await decrypt(row)), submittedAt: Number(row.submittedAt) });
    }
    await account(actor, s);
    return results;
  }

  const identity = (tenantId: string, invocationId: string) =>
    and(eq(receipts.tenantId, BigInt(tenantId)), eq(receipts.invocationId, invocationId));
  async function record(
    tx: Tx,
    auth: Authorization,
    receiptId: bigint,
    fields?: SecretRecord,
    sessionExpiresAt = 0,
  ): Promise<Receipt> {
    const policy = await lockTask(tx, BigInt(auth.todoId));
    if (
      policy.taskId !== BigInt(auth.taskId) ||
      policy.tenantId !== BigInt(auth.tenantId) ||
      policy.ownerId !== BigInt(auth.ownerUserId)
    )
      throw new MudError("FORBIDDEN");
    const lineId = BigInt(auth.targetLineId);
    const [line] = await tx
      .select()
      .from(lines)
      .where(and(eq(lines.lineId, lineId), eq(lines.todoId, policy.todoId)))
      .for("update");
    if (!line || line.executionId !== BigInt(auth.executionId)) throw new MudError("CONFLICT");
    const [prior] = await tx
      .select()
      .from(receipts)
      .where(identity(auth.tenantId, auth.invocationId))
      .for("update");
    if (prior) {
      if (
        prior.requestDigest !== auth.requestDigest ||
        prior.lineId !== lineId ||
        prior.attemptId !== BigInt(auth.attemptId) ||
        prior.operationId !== auth.operation.id
      )
        throw new MudError("CONFLICT");
      return prior;
    }
    const [old] = await tx
      .select({ revision: entries.revision, submitted: entries.submittedAt })
      .from(entries)
      .where(eq(entries.lineId, lineId))
      .for("update");
    const failed = await failedTargets(tx,policy);
    const now = BigInt(Date.now());
    const submit = auth.operation.id === "mint.followup.submit";
    let revision = old?.revision ?? 0;
    let receipt: Receipt["receipt"] = "rejected";
    if (
      fields &&
      !policy.finished &&
      !line.completed &&
      !failed.some(f => f.lineId === lineId) &&
      old?.submitted == null &&
      revision === auth.recordRevision &&
      now < sessionExpiresAt &&
      (policy.expiresAt === null || now < policy.expiresAt)
    ) {
      revision++;
      const entry = { fields, revision, updatedAt: now, submittedAt: submit ? now : null };
      if (old) await tx.update(entries).set(entry).where(eq(entries.lineId, lineId));
      else
        await tx.insert(entries).values({
          ...entry,
          lineId,
          tenantId: policy.tenantId,
          todoId: policy.todoId,
          accountId: BigInt(auth.accountId),
          authorId: policy.ownerId,
        });
      if (submit) await tx.update(lines).set({ completed: true }).where(eq(lines.lineId, lineId));
      const submittedCount = policy.submittedCount + (submit ? 1 : 0);
      await tx
        .update(policies)
        .set({
          revision: policy.revision + 1,
          submittedCount,
          finished: submittedCount + failed.length === policy.targetCount,
        })
        .where(eq(policies.taskId, policy.taskId));
      receipt = submit ? "followup.submitted" : "followup.saved";
    }
    const result = {
      receiptId,
      tenantId: policy.tenantId,
      todoId: policy.todoId,
      lineId,
      executionId: line.executionId,
      attemptId: BigInt(auth.attemptId),
      operationId: auth.operation.id,
      operationVersion: auth.operation.version,
      invocationId: auth.invocationId,
      requestDigest: auth.requestDigest,
      recordRevision: revision,
      receipt,
      occurredAt: now,
      pending: true,
      retryAt: 0n,
    };
    await tx.insert(receipts).values(result);
    return result;
  }
  async function reconcile(auth: Authorization) {
    // 与提交持同一把待办锁。若原调用尚未落库，用拒绝回执永久封闭迟到的提交。
    const id = BigInt(await d.next());
    return receiptBody(await db.transaction((tx) => record(tx, auth, id)));
  }
  async function invoke(page: PageScope, input: FormInput, sessionExpiresAt: number) {
    if (!Number.isSafeInteger(sessionExpiresAt) || sessionExpiresAt <= Date.now())
      throw new MudError("OPERATION_EXPIRED");
    // 写入的实时客户和模板权限由 Stem 兑换时回调 /authorize 核实。兑换后再次核对本人绑定。
    const { s, target, template: registered, actor } = await context(page, input.executionId);
    if ("expiresAt" in s && s.expiresAt !== undefined && s.expiresAt <= Date.now()) {
      await db.transaction((tx) => lockTask(tx, BigInt(s.todoId)));
      throw new MudError("CONFLICT");
    }
    const { executionId, viewRevision, recordRevision, buttonId, requestId } = input;
    const requestDigest = digest(
      JSON.stringify([
        page.pageId,
        executionId,
        viewRevision,
        recordRevision,
        buttonId,
        requestId,
        Object.entries(input.values).sort(([a], [b]) => a.localeCompare(b)),
      ]),
    );
    const { tenantId, accountId, instanceId, bindingVersion, pageId, host, recipientRef } = page;
    const scope = {
      tenantId,
      accountId,
      instanceId,
      bindingVersion,
      pageId,
      host,
      ...(recipientRef && { recipientRef }),
    };
    // 一旦请求发到 Stem，断链和事务提交结果不明均只允许核对原调用。
    try {
      const grant = await stem.executions("grant", {
        ...scope,
        executionId,
        viewRevision,
        recordRevision,
        buttonId,
        requestId,
        requestDigest,
        sessionExpiresAt,
      });
      if (!Check(Grant, grant)) throw new MudError("UNAVAILABLE");
      const { invocationId, token, template } = grant;
      // The registered template is an admission hint. A later customer may have
      // claimed a newer publication. Only Stem's authorized grant fixes the mapping.
      if (
        !Check(FollowupTemplate, template) ||
        !compatibleForm(registered, template)
      )
        throw new MudError("FORBIDDEN");
      if (template.focusPages) {
        validateTemplateSnapshot({
          name: template.name, environment: "wecom", purpose: template.purpose,
          components: template.components, focusPages: template.focusPages, bindings: template.bindings,
          ...(template.requireFilled && { requireFilled: template.requireFilled }),
          mainAction: template.mode === "automatic" ? { id: template.actionId, version: template.actionVersion } : null,
        });
        if (template.phaseRules || template.targetOnly || template.workbenchOrder || template.sidebarOrder)
          throw new MudError("FORBIDDEN");
      } else {
        if (host !== "sidebar") throw new MudError("FORBIDDEN");
        validatePhaseRules(template);
      }
      if (submission(template).button !== template.completion.button)
        throw new MudError("FORBIDDEN");
      const [prior] = await db.select().from(receipts).where(identity(tenantId, invocationId));
      let row = prior;
      if (!row) {
        if (!token || grant.state !== "issued") throw new MudError("RESULT_UNKNOWN");
        const auth = await stem.executions("redeem", {
          invocationId,
          token,
          requestDigest,
          audience: "maia-mint",
        });
        if (
          !Check(Redemption, auth) ||
          auth.invocationId !== invocationId ||
          auth.requestDigest !== requestDigest ||
          auth.requestId !== requestId ||
          auth.tenantId !== tenantId ||
          auth.accountId !== accountId ||
          auth.instanceId !== instanceId ||
          auth.bindingVersion !== bindingVersion ||
          auth.pageId !== pageId ||
          auth.host !== host ||
          auth.recipientRef !== recipientRef ||
          auth.ownerWorkspaceId !== s.ownerWorkspaceId ||
          auth.ownerUserId !== s.ownerUserId ||
          auth.executionId !== executionId ||
          auth.taskId !== s.taskId ||
          auth.todoId !== s.todoId ||
          auth.targetLineId !== target.targetLineId ||
          auth.templateId !== template.templateId ||
          auth.templateVersion !== template.templateVersion ||
          auth.manifestDigest !== template.manifestDigest ||
          auth.buttonId !== buttonId ||
          auth.operation.version !== 1 ||
          auth.viewRevision !== viewRevision ||
          auth.recordRevision !== recordRevision
        )
          throw new MudError("FORBIDDEN");
        let values: ReturnType<typeof mapFollowup>;
        let advance: ReturnType<typeof focusSources>;
        try {
          const binding = template.bindings.find((b) => b.button === buttonId);
          const submit = auth.operation.id === "mint.followup.submit";
          if (
            !binding ||
            auth.operation.id !== binding.operation.id ||
            submit !== (template.completion.button === buttonId)
          )
            throw new MudError("FORBIDDEN");
          values = mapFollowup(binding.inputs, input.values, submit, template.components);
          advance = focusSources(template, binding, input.values, auth.focusValues);
          if (
            auth.executor === "celt" &&
            (template.mode !== "automatic" || !submit ||
              recordRevision !== 0 ||
              values.needsFollowUp ||
              !/^【自动测试】[^\r\n]+$/u.test(values.notes))
          )
            throw new MudError("INVALID_INPUT");
        } catch (error) {
          // Close the redeemed invocation before returning a validation error.
          const rejected = await db.transaction(async (tx) => record(tx, auth, BigInt(await d.next())));
          await lifecycle.deliver(rejected);
          throw error;
        }
        const fields = await records.seal(
          purpose(tenantId, s.todoId, target.targetLineId, recordRevision + 1),
          { ...values, ...(advance && { advance }) },
          0,
        );
        const id = BigInt(await d.next());
        await account(actor, s);
        row = await db.transaction((tx) => record(tx, auth, id, fields, sessionExpiresAt));
      }
      if (row.requestDigest !== requestDigest || row.lineId !== BigInt(target.targetLineId))
        throw new MudError("CONFLICT");
      if (!(await lifecycle.deliver(row))) throw new MudError("RESULT_UNKNOWN");
      if (row.receipt === "rejected") throw new MudError("CONFLICT");
      return { receipt: row.receipt, recordRevision: row.recordRevision };
    } catch (error) {
      if (error instanceof MudError && error.code !== "UNAVAILABLE") throw error;
      throw new MudError("RESULT_UNKNOWN");
    }
  }
  return {
    read,
    invoke,
    reconcile,
    results,
    statuses: lifecycle.statuses,
    recover: lifecycle.recover,
    setAccess: (fn: Access) => {
      access = fn;
    },
    preview: async (actor: Subject, id: string) => lifecycle.preview(await cancellationScope(actor, id)),
    cancel: async (actor: Subject, id: string, input: Parameters<typeof lifecycle.cancel>[1]) =>
      lifecycle.cancel(await cancellationScope(actor, id), input),
  };
}
