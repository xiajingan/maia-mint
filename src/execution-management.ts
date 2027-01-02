import { terminalAccounts, terminals } from "../infrastructure/database/schema.js";
import { and, desc, eq, inArray, lt, isNull, or, gt } from "drizzle-orm";
import { tasks, todos, lines, policies } from "./followup-tables.js";
import { ExecutionEvent, progressRows, recordProgress, summarize } from "./execution-progress.js";
export { ExecutionEvent } from "./execution-progress.js";
import { due, lockTask, type Policy } from "./followup-lifecycle.js";
import { createFollowups } from "./followups.js";
import { FollowupTemplate } from "./followup-contracts.js";
export { FollowupTemplate } from "./followup-contracts.js";
import type { drizzle } from "drizzle-orm/mysql2";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { ExecutionComponentSchema, ExecutionTemplateDefinitionSchema } from "./template-definition.js";
import { focusTemplate, validateDesktopPath, validateTemplate } from "./execution-template.js";
import { defaultPhaseRules, submission } from "./template-operations.js";
import { MudError } from "../domain/errors.js";
import { IdSchema as id } from "../contracts/ids.js";
import type { Subject } from "../contracts/index.js";
import { digest, type InstallRecords } from "../application/wecom-install-records.js";
import type { StemTerminals } from "../infrastructure/stem-terminals.js";
import type { AutomationAssets } from "../application/automation-assets.js";
import type { createRecipientSnapshot } from "../application/bound-customer.js";
const name = Type.String({ minLength: 1, maxLength: 191 }),
  version = Type.Integer({ minimum: 1 });
const chatTemplate = {
  templateId: id,
  templateVersion: version,
  name,
  manifestDigest: Type.String({ minLength: 32, maxLength: 128 }),
  phaseRules: ExecutionTemplateDefinitionSchema.properties.phaseRules,
  focusPages: ExecutionTemplateDefinitionSchema.properties.focusPages,
  workbenchOrder: ExecutionTemplateDefinitionSchema.properties.workbenchOrder,
  sidebarOrder: ExecutionTemplateDefinitionSchema.properties.sidebarOrder,
  components: Type.Array(ExecutionComponentSchema, { minItems: 2, maxItems: 12 }),
};
export const Template = Type.Union([
  Type.Object({ ...chatTemplate, actionId: id, actionVersion: version }, { additionalProperties: false }),
  Type.Object({ ...chatTemplate, mode: Type.Literal("manual") }, { additionalProperties: false }),
]);
const common = {
  tenantId: id,
  terminalId: Type.Union([id, Type.Null()]),
  instanceId: id,
  channelAppId: id,
  accountId: id,
  bindingVersion: version,
  taskId: id,
  todoId: id,
  ownerWorkspaceId: id,
  ownerUserId: id,
  actorUserId: id,
  listVersion: Type.Literal(1),
};
const target = { targetLineId: id, targetId: id, recipientRef: name, name };
const limits = { minItems: 1, maxItems: 32 },
  strict = { additionalProperties: false };
const Snapshot = Type.Union([
  Type.Object(
    {
      ...common,
      template: Template,
      targets: Type.Array(
        Type.Object({ ...target, text: Type.String({ minLength: 1, maxLength: 1000 }) }, strict),
        limits,
      ),
    },
    strict,
  ),
  Type.Object(
    {
      ...common,
      template: FollowupTemplate,
      expiresAt: Type.Optional(Type.Integer({ minimum: 1 })),
      targets: Type.Array(Type.Object(target, strict), limits),
    },
    strict,
  ),
]);
const Registered = Type.Object({
  todoId: id,
  items: Type.Array(Type.Object({ targetLineId: id, executionId: id })),
});
type Event = Static<typeof ExecutionEvent>;
export type Registration = Static<typeof Snapshot>;
export const CreateTaskSchema = Type.Object(
  {
    accountId: id,
    templateId: id,
    targetIds: Type.Array(id, { minItems: 1, maxItems: 32, uniqueItems: true }),
    text: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    expiresAt: Type.Optional(Type.Integer({ minimum: 1, maximum: 8640000000000000 })),
    requestId: Type.String({ format: "uuid" }),
  },
  { additionalProperties: false },
);
export type Input = Static<typeof CreateTaskSchema>;
export function validateRegistration(s: Registration, r: unknown) {
  if (
    !Check(Registered, r) ||
    r.todoId !== s.todoId ||
    r.items.length !== s.targets.length ||
    new Set(r.items.map((x) => x.executionId)).size !== s.targets.length ||
    !s.targets.every((x) => r.items.some((y) => y.targetLineId === x.targetLineId))
  )
    throw new MudError("UNAVAILABLE");
  return r.items;
}
export function project(
  row: Pick<typeof lines.$inferSelect, "completed" | "sendStatus" | "handoffVersion" | "sendVersion">,
  e: Event,
) {
  if (e.fact === "handoff") {
    if (e.status !== "completed" && e.status !== "failed") throw new MudError("INVALID_INPUT");
    const completed = e.status === "completed";
    if (e.version === row.handoffVersion && completed !== row.completed) throw new MudError("CONFLICT");
    if (e.version <= row.handoffVersion) return row;
    return { ...row, completed: row.completed || completed, handoffVersion: e.version };
  }
  if (!["sent", "not_sent", "unknown"].includes(e.status)) throw new MudError("INVALID_INPUT");
  if (e.version === row.sendVersion && row.sendStatus !== e.status) throw new MudError("CONFLICT");
  return e.version > row.sendVersion ? { ...row, sendVersion: e.version, sendStatus: e.status } : row;
}
export function handoffStatus(row: { completed: boolean; handoffVersion: number }) {
  return row.completed ? "completed" : row.handoffVersion > 0 ? "failed" : "not_started";
}
function targetStatus(
  line: Parameters<typeof handoffStatus>[0],
  progress: (typeof progressRows.$inferSelect)["status"] | null | undefined,
  stop?: Policy["stopReason"],
) {
  if (line.completed) return "completed";
  if (handoffStatus(line) === "failed" || progress === "failed") return "failed";
  return stop ?? (progress === "queued" ? "not_started" : progress ?? "not_started");
}
const progressFor = (actor: Subject) => and(
  eq(progressRows.tenantId, BigInt(actor.tenantId)), eq(progressRows.todoId, lines.todoId),
  eq(progressRows.lineId, lines.lineId), eq(progressRows.executionId, lines.executionId),
);
const owned = ({ tenantId, userId }: Subject) =>
  and(eq(tasks.tenantId, BigInt(tenantId)), eq(tasks.ownerId, BigInt(userId)));
const purpose = (todoId: bigint) => "mint:todo:" + todoId;
export async function taskAccountLabels(db: ManagementDeps["db"], actor: Subject, accountIds: bigint[]) {
    return db.select({
      accountId: terminalAccounts.accountId, name: terminals.displayName, hostname: terminals.hostname,
      terminalId: terminals.id,
    }).from(terminalAccounts).leftJoin(terminals, and(eq(terminalAccounts.terminalId, terminals.id),
      eq(terminals.tenantId, terminalAccounts.tenantId), eq(terminals.ownerUserId, terminalAccounts.ownerUserId)))
      .where(and(eq(terminalAccounts.tenantId, BigInt(actor.tenantId)),
        eq(terminalAccounts.ownerUserId, BigInt(actor.userId)),
        inArray(terminalAccounts.accountId, accountIds)));
}
export interface ManagementDeps {
  accountLabels?: (actor: Subject, ids: bigint[]) => ReturnType<typeof taskAccountLabels>;
  db: Pick<ReturnType<typeof drizzle>, "select" | "transaction">;
  records: InstallRecords;
  next: () => Promise<string>;
  stem: StemTerminals;
  assets: AutomationAssets;
  recipients: ReturnType<typeof createRecipientSnapshot>;
}
// Resolve at task creation for validation and at the head of the queue for admission.
// Never accept a release selector from a task creator.
export async function latestTemplate(
  assets: AutomationAssets,
  actor: Subject,
  templateId: string,
  followup: boolean,
  executor: "manual" | "select",
): Promise<Registration["template"]> {
  const publication = await assets.resolveManual(actor, { id: templateId });
  if (!publication?.definition.mainAction) throw new MudError("INCOMPATIBLE");
  const manual = executor === "manual";
  // Resolving a desktop bundle can sign it. Check before that side effect and
  // recheck the delivered definition in case the publication changed meanwhile.
  if (!manual) validateDesktopPath(focusTemplate(templateId, publication.definition));
  const delivery = manual ? undefined : await assets.resolve(actor, templateId);
  const resolved = manual ? publication : delivery;
  if (!resolved) throw new MudError("INCOMPATIBLE");
  const { templateVersion, manifestDigest } = resolved;
  const definition = focusTemplate(templateId, resolved.definition);
  validateTemplate(definition, false);
  if (!manual) validateDesktopPath(definition);
  const { name, components, purpose, bindings } = definition;
  const base = { templateId, templateVersion, manifestDigest, name, components,
    ...(definition.focusPages ? { focusPages: definition.focusPages }
      : { phaseRules: definition.phaseRules ?? defaultPhaseRules(definition) }),
    ...(definition.workbenchOrder && { workbenchOrder: definition.workbenchOrder }),
    ...(definition.sidebarOrder && { sidebarOrder: definition.sidebarOrder }) };
  if (followup) {
    if (purpose !== "customer_followup" || !bindings) throw new MudError("INCOMPATIBLE");
    const form = { ...base, purpose, bindings, completion: submission(definition),
      ...(definition.targetOnly && { targetOnly: definition.targetOnly }),
      ...(definition.requireFilled && { requireFilled: definition.requireFilled }) };
    if (manual) return { ...form, mode: "manual" };
    if (!definition.mainAction || !delivery) throw new MudError("INCOMPATIBLE");
    return { ...form, mode: "automatic", actionId: delivery.actionId, actionVersion: delivery.actionVersion };
  }
  if (purpose) throw new MudError("INCOMPATIBLE");
  if (manual) return { ...base, mode: "manual" };
  if (!definition.mainAction || !delivery) throw new MudError("INCOMPATIBLE");
  return { ...base, actionId: delivery.actionId, actionVersion: delivery.actionVersion };
}
export function createManagement(d: ManagementDeps) {
  const { db, records, next, stem, assets } = d;
  const open = (r: typeof todos.$inferSelect) =>
    records.openRecord<Registration>(r.snapshot, purpose(r.todoId), Snapshot);
  const followups = createFollowups(d, open);
  async function dispatch(row: typeof todos.$inferSelect) {
    if (row.registeredAt !== 0n) return;
    const snap = await open(row);
    if ("purpose" in snap.template) {
      const policy = await db.transaction((tx) => lockTask(tx, row.todoId));
      if (policy.finished) return;
    }
    const items = validateRegistration(snap, await stem.executions("register", snap));
    await db.transaction(async (tx) => {
      const persisted = await tx.select().from(lines).where(eq(lines.todoId, row.todoId)).for("update");
      for (const entry of items) {
        const line = persisted.find((l) => String(l.lineId) === entry.targetLineId);
        if (!line || (line.executionId !== null && String(line.executionId) !== entry.executionId))
          throw new MudError("CONFLICT");
        if (line.executionId === null)
          await tx
            .update(lines)
            .set({ executionId: BigInt(entry.executionId) })
            .where(eq(lines.lineId, line.lineId));
      }
      await tx
        .update(todos)
        .set({ registeredAt: BigInt(Date.now()) })
        .where(eq(todos.todoId, row.todoId));
    });
  }
  async function publish(
    actor: Subject,
    input: Input,
    scope: Parameters<typeof d.recipients>[0] & { channelAppId: string },
  ) {
    const { templateId, accountId, text, targetIds, requestId } = input;
    const followup = text === undefined;
    if (!followup && input.expiresAt !== undefined)
      throw new MudError("INVALID_INPUT");
    if (
      (text !== undefined && !text.trim()) ||
      accountId !== scope.accountId ||
      scope.ownerUserId !== actor.userId ||
      scope.tenantId !== actor.tenantId
    )
      throw new MudError("INVALID_INPUT");
    // Preserve the historical digest format. A retry must use its original
    // executor even after a different main action is published.
    const fingerprint = (template: Registration["template"]) => digest(
      JSON.stringify([
        templateId,
        "purpose" in template ? template.mode : undefined,
        accountId,
        text,
        targetIds,
        ...(input.expiresAt === undefined ? [] : [input.expiresAt]),
      ]),
    );
    async function existing() {
      const [row] = await db
        .select({ todo: todos, hash: tasks.requestDigest })
        .from(tasks)
        .innerJoin(todos, eq(tasks.taskId, todos.taskId))
        .where(and(owned(actor), eq(tasks.requestId, requestId)))
        .limit(1);
      if (row && row.hash !== fingerprint((await open(row.todo)).template)) throw new MudError("CONFLICT");
      return row?.todo;
    }
    let row = await existing();
    if (!row) {
      const template = await latestTemplate(assets, actor, templateId, followup, scope.terminalId ? "select" : "manual");
      const requestDigest = fingerprint(template);
      const recipients = await d.recipients(scope, targetIds);
      const taskId = await next(),
        todoId = await next();
      const targets = await Promise.all(
        recipients.map(async (r) => ({ ...r, targetLineId: await next(), ...(!followup && { text }) })),
      );
      const snapshot = {
        ...scope,
        taskId,
        todoId,
        ownerWorkspaceId: actor.tenantId,
        actorUserId: actor.userId,
        listVersion: 1,
        template,
        targets,
        ...(input.expiresAt !== undefined && { expiresAt: input.expiresAt }),
      };
      if (!Check(Snapshot, snapshot)) throw new MudError("INCOMPATIBLE");
      const todo = {
        taskId: BigInt(taskId),
        todoId: BigInt(todoId),
        accountId: BigInt(accountId),
        registeredAt: 0n,
        snapshot: await records.seal(purpose(BigInt(todoId)), snapshot, 0),
      };
      try {
        await db.transaction(async (tx) => {
          await tx.insert(tasks).values({
            taskId: todo.taskId,
            tenantId: BigInt(actor.tenantId),
            ownerId: BigInt(actor.userId),
            requestId,
            requestDigest,
            createdAt: BigInt(Date.now()),
          });
          await tx.insert(todos).values(todo);
          if (followup) {
            if (input.expiresAt !== undefined && input.expiresAt <= Date.now())
              throw new MudError("INVALID_INPUT");
            await tx.insert(policies).values({
              taskId: todo.taskId,
              todoId: todo.todoId,
              tenantId: BigInt(actor.tenantId),
              ownerId: BigInt(actor.userId),
              targetCount: targets.length,
              submittedCount: 0,
              revision: 0,
              finished: false,
              stopPending: false,
              retryAt: 0n,
              expiresAt: input.expiresAt === undefined ? null : BigInt(input.expiresAt),
            });
          }
          await tx.insert(lines).values(
            targets.map((t) => ({
              lineId: BigInt(t.targetLineId),
              todoId: todo.todoId,
              completed: false,
              sendStatus: "unknown",
              handoffVersion: 0,
              sendVersion: 0,
            })),
          );
        });
        row = todo;
      } catch (error) {
        row = await existing();
        if (!row) throw error;
      }
    }
    // The durable outbox accepts retries without creating another task or target.
    try {
      await dispatch(row);
    } catch {
      throw new MudError("RESULT_UNKNOWN");
    }
    return { taskId: String(row.taskId), todoId: String(row.todoId) };
  }
  async function receive(e: Event) {
    return db.transaction(async (tx) => {
      // Same order as submit/stop: lock the Todo policy before the target.
      const [manual] = await tx.select().from(policies)
        .where(eq(policies.todoId,BigInt(e.todoId))).for("update");
      const [r] = await tx
        .select({ line: lines })
        .from(lines)
        .innerJoin(todos, eq(todos.todoId, lines.todoId))
        .innerJoin(tasks, eq(tasks.taskId, todos.taskId))
        .where(
          and(
            eq(lines.lineId, BigInt(e.targetLineId)),
            eq(todos.todoId, BigInt(e.todoId)),
            eq(tasks.taskId, BigInt(e.taskId)),
            eq(tasks.tenantId, BigInt(e.tenantId)),
          ),
        )
        .for("update");
      if (!r || (r.line.executionId !== null && r.line.executionId !== BigInt(e.executionId)))
        throw new MudError("CONFLICT");
      if (manual && (manual.taskId !== BigInt(e.taskId) || manual.tenantId !== BigInt(e.tenantId)))
        throw new MudError("CONFLICT");
      if (e.fact === "progress") {
        if (r.line.executionId === null) throw new MudError("CONFLICT");
        if (!r.line.completed) {
          const policy = manual && !manual.finished ? await lockTask(tx, manual.todoId) : manual;
          await recordProgress(tx, e, policy);
        }
        return {eventId:e.eventId};
      }
      if (manual) {
        // 业务完成和停止只认本地事务。Stem 的通知用于核对，不能覆盖已提交记录。
        if (e.fact !== "followup" || !["completed", "cancelled", "expired"].includes(e.status))
          throw new MudError("CONFLICT");
        // 注册回包丢失时，本地可能还没有 executionId。只确认已经停止的原明细，不补写关联。
        if (r.line.executionId === null && (!manual.stopReason || e.status === "completed"))
          throw new MudError("CONFLICT");
        // 完成回执可能比停止事实晚到 Stem。确认已过时的停止通知，不逆转正式记录。
        if ((e.status === "completed" && !r.line.completed) || (!r.line.completed && !manual.stopReason))
          throw new MudError("CONFLICT");
        return { eventId: e.eventId };
      }
      if (r.line.executionId === null) throw new MudError("CONFLICT");
      if (e.fact === "followup" || !e.attemptId) throw new MudError("INVALID_INPUT");
      const { completed, sendStatus, sendVersion, handoffVersion } = project(r.line, e);
      await tx
        .update(lines)
        .set({ completed, sendStatus, sendVersion, handoffVersion })
        .where(eq(lines.lineId, r.line.lineId));
      return { eventId: e.eventId };
    });
  }
  // H5 只读取当前账号的进度，不加载任务快照、客户内容或终端信息。
  async function taskStatus(actor: Subject, accountId: string, taskId: string, executionId: string) {
    const rows = await db.select({
      executionId: lines.executionId, completed: lines.completed, handoffVersion: lines.handoffVersion,
      progress: progressRows.status, stopReason: policies.stopReason,
      expiresAt: policies.expiresAt, finished: policies.finished,
    }).from(tasks)
      .innerJoin(todos, eq(tasks.taskId, todos.taskId))
      .innerJoin(lines, eq(lines.todoId, todos.todoId))
      .leftJoin(progressRows, progressFor(actor))
      .leftJoin(policies, and(eq(policies.todoId, todos.todoId), eq(policies.taskId, tasks.taskId)))
      .where(and(owned(actor), eq(tasks.taskId, BigInt(taskId)), eq(todos.accountId, BigInt(accountId))))
      .limit(limits.maxItems + 1);
    const id = BigInt(executionId);
    const current = rows.find(row => row.executionId === id);
    if (!current || rows.length > limits.maxItems) return;
    const stop = current.stopReason ?? (current.finished === false && due({
      finished: current.finished, expiresAt: current.expiresAt,
    }) ? "expired" : null);
    return summarize(rows.map(row => ({ status: targetStatus(row, row.progress, stop) })), stop).status;
  }
  async function list(actor: Subject, cursor?: string, taskId?: string) {
    const rows = await db
      .select({ createdAt: tasks.createdAt, todo: todos })
      .from(tasks)
      .innerJoin(todos, eq(tasks.taskId, todos.taskId))
      .where(
        and(
          owned(actor),
          cursor ? lt(tasks.taskId, BigInt(cursor)) : undefined,
          taskId ? eq(tasks.taskId, BigInt(taskId)) : undefined,
        ),
      )
      .orderBy(desc(tasks.taskId))
      .limit(21);
    const page = rows.slice(0, 20);
    const names = page.length && d.accountLabels
      ? await d.accountLabels(actor, page.map(p => p.todo.accountId)) : [];
    const manualStatus = await followups.statuses(page.map((x) => x.todo.todoId));
    const facts = page.length
      ? await db
          .select({line:lines, progress:progressRows})
          .from(lines)
          .leftJoin(progressRows, progressFor(actor))
          .where(
            inArray(
              lines.todoId,
              page.map((r) => r.todo.todoId),
            ),
          )
      : [];
    const items = await Promise.all(
      page.map(async ({ createdAt, todo }) => {
        const s = await open(todo);
        const state = manualStatus.get(todo.todoId);
        const manual = "purpose" in s.template;
        if (manual !== !!state) throw new MudError("UNAVAILABLE");
        const records = manual && taskId ? await followups.results(actor, s) : undefined;
        const results = s.targets.map(({ name, targetId, targetLineId }) => {
          const fact = facts.find(f => String(f.line.lineId) === targetLineId && f.line.todoId === todo.todoId);
          if (!fact) throw new MudError("UNAVAILABLE");
          const {line,progress} = fact;
          const followup = records?.get(targetLineId);
          const status = followup ? "completed" : targetStatus(line, progress?.status, state?.stopReason);
          return {
            name, targetId, status,
            ...(progress?.reason && progress.status === status && { reason:progress.reason }),
            ...(!state && {sendStatus:line.sendStatus}),
            ...(followup && { followup }),
          };
        });
        const label = names.find(n => String(n.accountId) === s.accountId);
        const offline = taskId && "actionId" in s.template && label?.terminalId && String(label.terminalId) === s.terminalId &&
          results.some(item => item.status === "not_started") &&
          await d.stem.binding.context({tenantId: actor.tenantId, terminalId: s.terminalId})
            .then(result => result.connection === "offline", () => false);
        return {
          taskId: s.taskId,
          accountId: s.accountId,
          ...(label && {accountLabel: label.name ?? label.hostname ?? "未关联终端"}),
          ...(offline && {terminalOffline:true}),
          templateId: s.template.templateId,
          ...("purpose" in s.template && { followupMode: s.template.mode }),
          templateName: s.template.name,
          createdAt: new Date(Number(createdAt)).toISOString(),
          ...(state && {
            purpose: "customer_followup",
            pendingConfirmation: state.pending,
            ...(state.expiresAt !== null && { expiresAt: Number(state.expiresAt) }),
            ...(state.stopReason && { stopReason: state.stopReason, stoppedAt: Number(state.stoppedAt) }),
          }),
          targetCount: results.length,
          ...summarize(results,state?.stopReason),
          ...(taskId && { items: results }),
        };
      }),
    );
    return { items, ...(rows.length > 20 && { nextCursor: items.at(-1)!.taskId }) };
  }
  // 轮转游标避免某一批失败任务长期阻塞后续注册。停止的待办绝不重新派发。
  let after = 0n;
  async function registerPending() {
    const rows = await db
      .select({ todo: todos })
      .from(todos)
      .leftJoin(policies, eq(policies.todoId, todos.todoId))
      .where(
        and(
          eq(todos.registeredAt, 0n),
          gt(todos.todoId, after),
          or(isNull(policies.taskId), eq(policies.finished, false)),
        ),
      )
      .orderBy(todos.todoId)
      .limit(16);
    after = rows.length === 16 ? (rows.at(-1)?.todo.todoId ?? 0n) : 0n;
    let failed = false;
    for (const { todo } of rows) {
      try {
        await dispatch(todo);
      } catch {
        failed = true;
      }
    }
    if (failed) throw new MudError("RESULT_UNKNOWN");
  }
  let registering: Promise<void> | undefined;
  async function recover() {
    if (!registering)
      registering = registerPending().finally(() => {
        registering = undefined;
      });
    await Promise.all([followups.recover(), registering]);
  }
  return { publish, receive, list, taskStatus, recover, assets, recipients: d.recipients, followups };
}
export type Management = ReturnType<typeof createManagement>;
