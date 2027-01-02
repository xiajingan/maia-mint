import { readFile } from "node:fs/promises";
import { randomUUID, randomBytes } from "node:crypto";
import { createPool, createConnection } from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { test, expect, vi } from "vitest";
import { createManagement } from "../src/mint/execution-management.js";
import { createInstallRecords } from "../src/application/wecom-install-records.js";
import { createSecretCipher } from "../src/infrastructure/wecom/secrets.js";
import { defaultPhaseRules, followupTemplate, submission } from "../src/mint/template-operations.js";
import { MudError } from "../src/domain/errors.js";

const port = Number(process.env.MINT_TIDB_PORT);
const actor = { tenantId: "10", userId: "11" };
const account = {
  tenantId: "10",
  ownerUserId: "11",
  instanceId: "12",
  terminalId: null,
  accountId: "14",
  bindingVersion: 1,
  channelAppId: "15",
};
const page = {
  tenantId: "10",
  ownerUserId: "11",
  accountId: "14",
  instanceId: "12",
  bindingVersion: 1,
  pageId: "c".repeat(64),
  host: "sidebar",
  recipientRef: "ref31",
};
const pageB = { ...page, recipientRef: "ref32" };
const pageC = { ...page, recipientRef: "ref33" };
const input = (executionId, buttonId, recordRevision, notes) => ({
  executionId,
  buttonId,
  recordRevision,
  viewRevision: 1,
  requestId: randomUUID(),
  values: { notes: { value: notes }, follow: { checked: false } },
});
const task = () => ({
  templateId: "35",
  accountId: "14",
  requestId: randomUUID(),
  targetIds: ["31", "32", "33"],
});
const session = () => Date.now() + 500000;

function fixture(pool) {
  let id = 7100000000000000000n;
  const next = async () => String(++id);
  const records = createInstallRecords({
    ids: { next },
    activeKeyVersion: "test",
    cipher: createSecretCipher(new Map([["test", randomBytes(32)]])),
  });
  const manifestDigest = "b".repeat(64);
  const definition = followupTemplate();
  const {components,bindings,name,purpose}=definition;
  const completion = submission(definition);
  const template = {components,bindings,completion,name,purpose,mode:"manual",templateId:"35",templateVersion:1,manifestDigest};
  const chat={ name:"单聊", environment:"wecom", mainAction:{id:"26",version:1},
    components:["contact","text"].map(type => ({ id:type, label:type, type, version:1 })) };
  const resolve=async(_, pin)=>pin.id === "35" ? {definition,templateVersion:1,manifestDigest} : undefined;
  const targets = new Map(),
    grants = new Map(),
    requests = new Map(),
    settled = new Map(),
    stopped = new Map();
  const opts = { settle: false, stop: false, revoked: false };
  const stem = {
    executions: vi.fn(async (op, b) => {
      if (op === "register") {
        if (b.template.purpose) expect(b.template.actionId).toBeUndefined();
        const items = b.targets.map((t) => {
          if (b.template.purpose) expect(t.text).toBeUndefined();
          const executionId = String(BigInt(t.targetLineId) + 100000n);
          targets.set(executionId, { targetLineId: t.targetLineId, taskId: b.taskId, todoId: b.todoId });
          return { targetLineId: t.targetLineId, executionId };
        });
        return { todoId: b.todoId, items };
      }
      if (op === "grant") {
        const prior = requests.get(b.requestId);
        if (prior) {
          if (grants.get(prior).requestDigest !== b.requestDigest) throw new MudError("CONFLICT");
          return { template, invocationId: prior, state: "settled" };
        }
        const invocationId = randomUUID();
        const { sessionExpiresAt, ...rest } = b;
        expect(sessionExpiresAt).toBeGreaterThan(Date.now());
        grants.set(invocationId, {
          ...rest,
          ...targets.get(b.executionId),
          invocationId,
          attemptId: "21",
          executor: "manual",
          ownerUserId: "11",
          ownerWorkspaceId: "10",
          templateId: "35",
          templateVersion: 1,
          manifestDigest,
          operation: { id: "mint.followup." + b.buttonId, version: 1 },
        });
        requests.set(b.requestId, invocationId);
        return { template, invocationId, state: "issued", token: "x".repeat(43) };
      }
      if (op === "redeem") {
        expect(b.audience).toBe("maia-mint");
        const auth = grants.get(b.invocationId);
        if (opts.beforeWrite) await opts.beforeWrite(auth);
        return auth;
      }
      if (op === "settle") {
        if (opts.settle) throw new MudError("UNAVAILABLE");
        settled.set(b.invocationId, b.receipt);
      }
      if (op === "stop") {
        if (opts.stop) throw new MudError("UNAVAILABLE");
        stopped.set(b.todoId, b.reason);
      }
      return { accepted: true };
    }),
  };
  function start() {
    const m = createManagement({
      db: drizzle(pool),
      records,
      next,
      stem,
      assets: {
        resolveManual:async (actor,pin)=>pin.id==="25" ? {definition:chat,templateVersion:1,manifestDigest} : resolve(actor,pin),resolveManualStarted:resolve,
        resolve:async () => ({
          definition:chat,
          templateVersion:1, manifestDigest, actionId:"26", actionVersion:1,
        }),
      },
      recipients: async (_, ids) =>
        ids.map((targetId) => ({ targetId, name: "客户" + targetId, recipientRef: "ref" + targetId })),
    });
    m.followups.setAccess(async () => {
      if (opts.revoked) throw new MudError("FORBIDDEN");
      return account;
    });
    return m;
  }
  const ids = (todoId) => Array.from(targets.keys()).filter((id) => targets.get(id).todoId === todoId);
  return { start, opts, ids, stopped, settled, grants, targets, template };
}

// MINT_TIDB_PORT 指向独立的本机 TiDB。只创建并清理本测试的随机库。
test.runIf(port > 0)(
  "跟进待办真实 TiDB 事务、加密、双端冲突、停止及回执恢复",
  async () => {
    const cfg = { host: "127.0.0.1", port, user: "root", supportBigNumbers: true, bigNumberStrings: true };
    const admin = await createConnection(cfg);
    const database = "mint_followups_" + randomBytes(8).toString("hex");
    await admin.query("CREATE DATABASE ??", [database]);
    const pool = createPool({ ...cfg, database });
    try {
      for (const migration of ["0046_mint_tasks", "0047_mint_followups", "0050_mint_execution_progress"]) {
        const sql = await readFile(
          new URL("../../../maia-mud/drizzle/" + migration + ".sql", import.meta.url),
          "utf8",
        );
        for (const statement of sql.split("--> statement-breakpoint")) await pool.query(statement);
      }
      const { start, opts, ids, stopped, settled, grants, targets, template } = fixture(pool);
      const m = start(),
        f = m.followups;
      const queue = await m.publish(actor, task(), account);
      const [firstId, middleId, lastId] = ids(queue.todoId);
      const status = (executionId, taskId = queue.taskId) =>
        m.taskStatus(actor, account.accountId, taskId, executionId);
      expect(await status(firstId)).toBe("not_started");
      for (const mismatch of [{ tenantId: "99" }, { userId: "99" }])
        expect(await m.taskStatus({ ...actor, ...mismatch }, account.accountId, queue.taskId, firstId)).toBeUndefined();
      expect(await m.taskStatus(actor, "99", queue.taskId, firstId)).toBeUndefined();
      expect(await status("99")).toBeUndefined();
      const event = (executionId, version, status, reason) => ({
        ...targets.get(executionId), executionId, version, status, ...(reason && { reason }),
        eventId: randomUUID(), tenantId:"10", attemptId:"201", fact:"progress", occurredAt:new Date().toISOString(),
      });
      const detailFor = async () => (await start().list(actor, undefined, queue.taskId)).items[0];
      const fail = event(firstId, 3, "failed", "before_steps");
      for (const key of ["tenantId","taskId","todoId","targetLineId","executionId"])
        await expect(m.receive({ ...fail, [key]:"999" })).rejects.toMatchObject({ code:"CONFLICT" });
      await m.receive(event(firstId, 2, "running"));
      expect(await detailFor()).toMatchObject({status:"running",failedCount:0,reviewCount:0});
      await m.receive(fail);
      await m.receive(fail);
      await m.receive(event(firstId, 2, "running"));
      await m.receive(event(firstId, 4, "queued"));
      await expect(m.receive({...fail,reason:"rejected"})).rejects.toMatchObject({ code:"CONFLICT" });
      expect(await detailFor()).toMatchObject({status:"running",failedCount:1,reviewCount:0,
        items:[{status:"failed",reason:"before_steps"},{status:"not_started"},{status:"not_started"}]});
      expect(await status(middleId)).toBe("running");
      await m.receive(event(middleId, 3, "review", "unconfirmed"));
      expect(await detailFor()).toMatchObject({status:"needs_attention",failedCount:1,reviewCount:1});
      expect(await status(lastId)).toBe("needs_attention");
      await m.receive(event(middleId, 4, "failed", "rejected"));
      const preview = await f.preview(actor,queue.taskId);
      await f.invoke(pageC,input(lastId,"submit",0,"第三项完成"),session());
      await m.receive(event(lastId, 4, "failed", "before_submit"));
      expect(await detailFor()).toMatchObject({status:"partial_success",failedCount:2,completedCount:1,reviewCount:0});
      expect(await status(lastId)).toBe("partial_success");
      await expect(f.cancel(actor,queue.taskId,preview)).rejects.toMatchObject({code:"CONFLICT"});
      const closed = await m.publish(actor, { ...task(), targetIds:["31"] }, account);
      const closedId = ids(closed.todoId)[0];
      await m.receive(event(closedId,2,"failed","preparation_failed"));
      expect((await start().list(actor,undefined,closed.taskId)).items[0]).toMatchObject({
        status:"failed",completedCount:0,failedCount:1,
      });
      await expect(f.preview(actor,closed.taskId)).rejects.toMatchObject({ code:"CONFLICT" });
      const chat = await m.publish(actor,{ ...task(),templateId:"25", targetIds:["31","32"], text:"一条消息" }, { ...account, terminalId: "13" });
      const [x,y] = ids(chat.todoId);
      expect(await status(x)).toBeUndefined();
      const chatDetail = async () => (await start().list(actor,undefined,chat.taskId)).items[0];
      await m.receive({...event(x,1,"failed"),fact:"handoff"});
      expect(await status(y, chat.taskId)).toBe("running");
      await m.receive(event(x,2,"running"));
      await m.receive({...event(y,2,"sent"),fact:"send"});
      await m.receive(event(y,3,"review","unconfirmed"));
      expect(await chatDetail()).toMatchObject({
        status:"needs_attention", failedCount:1, reviewCount:1, completedCount:0,
        items:[{status:"failed",sendStatus:"unknown"},{status:"review",reason:"unconfirmed",sendStatus:"sent"}]
      });
      await m.receive({...event(y,1,"completed"),fact:"handoff"});
      await m.receive(event(y,4,"failed","before_submit"));
      expect(await chatDetail()).toMatchObject({
        status:"partial_success",failedCount:1,completedCount:1,reviewCount:0,
        items:[{status:"failed"},{status:"completed",sendStatus:"sent"}],
      });
      const previouslySubmitted = [...settled.values()].filter(s => s === "followup.submitted").length;
      const req = task();
      const t = await m.publish(actor, req, account);
      expect(await m.publish(actor, req, account)).toEqual(t);
      await expect(m.publish(actor, { ...req, targetIds: ["32"] }, account)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const [a, b, c] = ids(t.todoId);
      template.phaseRules = defaultPhaseRules(template);
      template.phaseRules.completed.componentId = "save";
      await expect(f.invoke(page, input(a, "submit", 0, "错误回执"), session()))
        .rejects.toMatchObject({ code: "INCOMPATIBLE" });
      template.phaseRules = defaultPhaseRules(template);
      template.completion.button = "save";
      await expect(f.invoke(page, input(a, "submit", 0, "错误按钮"), session()))
        .rejects.toMatchObject({ code: "FORBIDDEN" });
      template.completion.button = "submit";
      expect(await f.read(page, a)).toEqual({ notes: "", recordRevision: 0, needsFollowUp: false });
      const first = input(a, "save", 0, "草稿秘密");
      expect(await f.invoke(page, first, session())).toMatchObject({
        receipt: "followup.saved",
        recordRevision: 1,
      });
      expect(await f.invoke(page, first, session())).toMatchObject({ recordRevision: 1 });
      await expect(f.invoke(page, input(a, "save", 0, "旧版本"), session())).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await expect(f.invoke(page, input(a, "submit", 1, "    "), session())).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      const sidebar = { ...page, pageId: "d".repeat(64) };
      expect(await f.read(sidebar, a)).toMatchObject({ notes: "草稿秘密", recordRevision: 1 });
      await expect(f.read({ ...sidebar, recipientRef: "ref33" }, a)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect(await f.invoke(sidebar, input(a, "save", 1, "第二次保存"), session())).toMatchObject({
        recordRevision: 2,
      });
      opts.settle = true;
      const submit = input(a, "submit", 2, " 正式内容 ");
      await expect(f.invoke(page, submit, session())).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
      expect((await m.list(actor, undefined, t.taskId)).items[0]).toMatchObject({
        completedCount: 1,
        pendingConfirmation: true,
      });
      opts.settle = false;
      const time = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16000);
      await start().recover();
      time.mockRestore();
      expect(await f.invoke(page, submit, session())).toMatchObject({
        recordRevision: 3,
        receipt: "followup.submitted",
      });
      expect([...settled.values()].filter((s) => s === "followup.submitted")).toHaveLength(previouslySubmitted + 1);
      const submitted = [...grants.values()].find((g) => g.requestId === submit.requestId);
      expect((await f.reconcile(submitted)).receipt).toBe("followup.submitted");
      const initial = await f.preview(actor, t.taskId);
      expect(initial.draftCount).toBe(0);
      await f.invoke(pageB, input(b, "save", 0, "待清理文本"), session());
      await expect(f.cancel(actor, t.taskId, initial)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(f.preview({ ...actor, userId: "99" }, t.taskId)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      opts.revoked = true;
      await expect(f.read(pageB, b)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(m.list(actor, undefined, t.taskId)).rejects.toMatchObject({ code: "FORBIDDEN" });
      opts.revoked = false;
      const second = await m.publish(actor, task(), account);
      const [d] = ids(second.todoId);
      await f.invoke(page, input(d, "save", 0, "保留另一任务草稿"), session());
      for (const query of ["SELECT * FROM mint_customer_followups", "SELECT * FROM mint_followup_receipts"]) {
        const [rows] = await pool.query(query);
        expect(JSON.stringify(rows)).not.toMatch(/正式内容|待清理文本|任务草稿/);
      }
      const impact = await f.preview(actor, t.taskId);
      expect(impact.draftCount).toBe(1);
      opts.stop = true;
      expect(await f.cancel(actor, t.taskId, impact)).toEqual({ status: "cancelled" });
      opts.stop = false;
      const retry = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16000);
      await start().recover();
      retry.mockRestore();
      expect(stopped.get(t.todoId)).toBe("cancelled");
      expect(await f.cancel(actor, t.taskId, impact)).toEqual({ status: "cancelled" });
      await expect(f.read(pageB, b)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(f.invoke(pageC, input(c, "submit", 0, "迟到"), session())).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const cancelled = (await m.list(actor, undefined, t.taskId)).items[0];
      const failedBeforeStop = (id, time) => ({
        ...event(id, 3, "failed", "before_submit"), occurredAt:new Date(time).toISOString(),
      });
      await m.receive(failedBeforeStop(b, cancelled.stoppedAt + 1));
      await m.receive(failedBeforeStop(c, cancelled.stoppedAt - 1));
      await m.receive(failedBeforeStop(c, cancelled.stoppedAt - 1));
      await m.receive(failedBeforeStop(a, cancelled.stoppedAt - 1));
      const detail = (await m.list(actor, undefined, t.taskId)).items[0];
      expect(detail).toMatchObject({
        completedCount: 1,
        targetCount: 3,
        status: "partial_success",
        stopReason: "cancelled",
        stoppedAt: cancelled.stoppedAt,
        failedCount: 1,
        items: [
          { status: "completed", followup: { notes: "正式内容", needsFollowUp: false } },
          { status: "cancelled" },
          { status: "failed", reason: "before_submit" },
        ],
      });
      expect(JSON.stringify(detail)).not.toContain("待清理文本");
      expect((await f.read(page, d)).notes).toBe("保留另一任务草稿");
      const [remaining] = await pool.execute("SELECT * FROM mint_customer_followups WHERE todo_id=?", [
        t.todoId,
      ]);
      expect(remaining).toHaveLength(1);
      const race = await Promise.allSettled(
        [1, 2].map((i) => f.invoke(page, input(d, "submit", 1, "并发" + i), session())),
      );
      expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(race.find((x) => x.status === "rejected").reason).toMatchObject({ code: "CONFLICT" });
      const expiresAt = Date.now() + 60000;
      const exp = await m.publish(actor, { ...task(), expiresAt }, account);
      const [e, g, h] = ids(exp.todoId);
      await f.invoke(page, input(e, "submit", 0, "保留到期前记录"), session());
      await f.invoke(pageB, input(g, "save", 0, "到期清除"), session());
      const atDeadline = vi.spyOn(Date, "now").mockReturnValue(expiresAt);
      expect(await status(g, exp.taskId)).toBe("partial_success");
      await expect(f.invoke(pageB, input(g, "submit", 1, "到点"), session())).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await start().recover();
      expect(stopped.get(exp.todoId)).toBe("expired");
      expect(await f.cancel(actor, exp.taskId, { revision: 0, draftCount: 0 })).toEqual({
        status: "expired",
      });
      await m.receive(failedBeforeStop(e, expiresAt-1));
      await m.receive(failedBeforeStop(g, expiresAt));
      await m.receive(failedBeforeStop(h, expiresAt-1));
      await m.receive({...event(g,4,"running"),occurredAt:new Date(expiresAt-1).toISOString()});
      expect((await m.list(actor, undefined, exp.taskId)).items[0]).toMatchObject({
        failedCount:1,
        items:[
          { status:"completed", followup:{notes:"保留到期前记录"} },
          { status:"expired" },
          { status:"failed", reason:"before_submit" },
        ],
        stopReason: "expired",
        completedCount: 1,
        stoppedAt: expiresAt,
      });
      atDeadline.mockRestore();
      const lost = await m.publish(actor, task(), account);
      opts.beforeWrite = async (auth) => {
        expect((await f.reconcile(auth)).receipt).toBe("rejected");
      };
      await expect(
        f.invoke(page, input(ids(lost.todoId)[0], "submit", 0, "已封闭"), session()),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await m.list(actor, undefined, lost.taskId)).items[0].completedCount).toBe(0);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
      await admin.query("DROP DATABASE ??", [database]);
      await admin.end();
    }
  },
  60000,
);
