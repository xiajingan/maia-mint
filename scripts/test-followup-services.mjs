// 先构建相邻的 Mud、Stem。只连本机隔离 TiDB，不调用外部企微。
// MINT_TIDB_PORT=15400 node scripts/test-followup-services.mjs
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../../maia-stem/dist/app.js";
import { openDatabase } from "../../maia-stem/dist/db.js";
import { migrateDatabase } from "../../maia-stem/dist/migration.js";
import { createMudClient } from "../../maia-stem/dist/mud.js";
import { executionStore } from "../../maia-stem/dist/execution-store.js";
import { createManagement } from "../../maia-mud/dist/mint/execution-management.js";
import { registerTaskRoutes } from "../../maia-mud/dist/mint/task-routes.js";
import { createTasks } from "../../maia-mud/dist/mint/tasks.js";
import { followupTemplate } from "../../maia-mud/dist/mint/template-operations.js";
import { createInstallRecords } from "../../maia-mud/dist/application/wecom-install-records.js";
import { currentExecution } from "../../maia-mud/dist/application/execution-session.js";
import { loadStemTerminals } from "../../maia-mud/dist/infrastructure/stem-terminals.js";
import { createSecretCipher } from "../../maia-mud/dist/infrastructure/wecom/secrets.js";
import { MudError } from "../../maia-mud/dist/domain/errors.js";
import { safeError } from "../../maia-mud/dist/http/errors.js";
const require = createRequire(new URL("../../maia-mud/package.json", import.meta.url));
const { createPool, createConnection } = require("mysql2/promise");
const { drizzle } = require("drizzle-orm/mysql2");
const Fastify = require("fastify");
const port = Number(process.env.MINT_TIDB_PORT);
assert(Number.isInteger(port) && port > 0 && port <= 65535, "请指定本机隔离 TiDB 端口 MINT_TIDB_PORT");
const config = { host: "127.0.0.1", port, user: "root", supportBigNumbers: true, bigNumberStrings: true };
const admin = await createConnection(config);
const suffix = randomBytes(8).toString("hex");
const mintDb = "mint_form_test_" + suffix,
  stemDb = "stem_form_test_" + suffix;
const keys = await mkdtemp(join(tmpdir(), "mint-form-test-"));
const mint = Fastify();
let stem, pool, database;
try {
  for (const name of [mintDb, stemDb]) await admin.query("CREATE DATABASE ??", [name]);
  database = openDatabase("mysql://root@127.0.0.1:" + port + "/" + stemDb);
  await migrateDatabase(database);
  pool = createPool({ ...config, database: mintDb });
  for (const migration of ["0046_mint_tasks", "0047_mint_followups"]) {
    const sql = await readFile(
      new URL("../../maia-mud/drizzle/" + migration + ".sql", import.meta.url),
      "utf8",
    );
    for (const statement of sql.split("--> statement-breakpoint")) await pool.query(statement);
  }
  let seq = 7100000000000000000n;
  const next = async () => String(++seq);
  const inboundKey = randomBytes(32),
    outboundKey = randomBytes(32);
  const mudToStemKeyFile = join(keys, "in"),
    stemToMudKeyFile = join(keys, "out");
  await writeFile(mudToStemKeyFile, inboundKey.toString("hex"), { mode: 0o600 });
  await writeFile(stemToMudKeyFile, outboundKey.toString("hex"), { mode: 0o600 });
  let mud;
  // 服务只在对方已启动后才开始业务请求。所有跨服务调用均走真实 HTTP、JWT 和 Schema。
  const gateway = {
    authorizeExecution: (input) => mud.authorizeExecution(input),
    executionEvent: (input) => mud.executionEvent(input),
    reconcileFollowup: (input) => mud.reconcileFollowup(input),
  };
  stem = buildApp({
    database,
    mud: gateway,
    inboundKey,
    outboundKey,
    minimumCeltVersion: "1.0.0",
    nextTaskId: next,
  });
  const listen = { host: "127.0.0.1", port: 0 };
  const stemOrigin = await stem.listen(listen);
  const transport = await loadStemTerminals({ stemOrigin, stemToMudKeyFile, mudToStemKeyFile });
  const records = createInstallRecords({
    ids: { next },
    activeKeyVersion: "local",
    cipher: createSecretCipher(new Map([["local", randomBytes(32)]])),
  });
  const actor = { tenantId: "10", userId: "11" };
  const account = {
    ownerUserId: "11",
    contactId: "18",
    instanceId: "12",
    terminalId: "13",
    accountId: "14",
    bindingVersion: 1,
  };
  let allowed = true;
  let customerChecks = 0;
  let customerAllowed = true;
  let suppressReceipt = false;
  let loseRegistrationReply = false;
  const management = createManagement({
    db: drizzle(pool),
    records,
    next,
    stem: {
      ...transport,
      executions: async (operation, body) => {
        if (suppressReceipt && operation === "settle") throw new Error("模拟 Mint 写入后通知丢失");
        const response = await transport.executions(operation, body);
        if (loseRegistrationReply && operation === "register") throw new Error("模拟注册响应丢失");
        return response;
      },
    },
    assets: {
      resolveManual: async (_, pin) =>
        pin.id === "35" && pin.version === 1
          ? { definition: followupTemplate(), manifestDigest: "b".repeat(64) }
          : undefined,
    },
    recipients: async (_, ids) => {
      customerChecks++;
      if (!customerAllowed) throw new MudError("FORBIDDEN");
      return ids.map((targetId) => ({ targetId, name: "客户" + targetId, recipientRef: "ref" + targetId }));
    },
  });
  const tasks = createTasks({
    management,
    channelAppId: "15",
    activeMember: async () => allowed,
    accountNameTargets: async () => [account],
    store: {
      transaction: (fn) =>
        fn({
          lockTerminal: async () => ({ ownerUserId: "11", accessState: "registered" }),
          accountForTerminal: async () => account,
        }),
    },
  });
  mint.setErrorHandler((error, req, reply) => {
    if (error.validation) return reply.code(400).send({});
    const response = safeError(error, req.id);
    return reply.code(response.status).send(response.body);
  });
  registerTaskRoutes(mint, async () => actor, tasks, transport);
  const mintOrigin = await mint.listen(listen);
  mud = createMudClient(new URL(mintOrigin), outboundKey);
  const queue = executionStore(database.db, next, Date.now, mud, () => true);
  const taskPath = "/api/mint/v1/execution-tasks";
  const request = async (method, path, payload) => {
    const response = await mint.inject({ method, url: taskPath + path, payload });
    assert.equal(response.statusCode, 200, method + " " + path + " " + response.statusCode);
    return response.json();
  };
  const publish = (targetIds, extra = {}) =>
    request("POST", "", {
      accountId: "14",
      templateId: "35",
      templateVersion: 1,
      targetIds,
      requestId: randomUUID(),
      ...extra,
    });
  const base = { tenantId: "10", instanceId: "12", accountId: "14", bindingVersion: 1 };
  const workbench = { ...base, pageId: "c".repeat(64), ownerUserId: "11", host: "workbench" };
  const sidebar = { ...workbench, pageId: "d".repeat(64), host: "sidebar", recipientRef: "ref31" };
  const current = async (page = workbench) =>
    (
      await currentExecution(
        transport.executions,
        { ...base, terminalId: "13", pageId: page.pageId },
        page.recipientRef,
      )
    )?.form;
  const input = (t, buttonId, recordRevision, notes) => ({
    executionId: t.executionId,
    viewRevision: t.viewRevision,
    buttonId,
    recordRevision,
    requestId: randomUUID(),
    values: { notes: { value: notes }, follow: { checked: false } },
  });
  const invoke = (scope, body) => management.followups.invoke(scope, body, Date.now() + 60000);
  const first = await publish(["31", "32", "33"]);
  const nextTask = await publish(["34"]);
  const a = await current();
  assert.equal(a.taskId, first.taskId);
  assert.equal(a.recipientRef, "ref31");
  assert.equal(a.enabled, true);
  const wrong = { ...sidebar, recipientRef: "ref33" };
  assert.equal((await current(wrong)).enabled, false);
  await assert.rejects(invoke(wrong, input(a, "save", 0, "越权")), { code: "FORBIDDEN" });
  const save = input(a, "save", 0, "初次保存");
  const beforeWrite = customerChecks;
  assert.deepEqual(await invoke(workbench, save), { receipt: "followup.saved", recordRevision: 1 });
  assert.equal(customerChecks - beforeWrite, 1, "每次写入在兑换前只进行一次实时客户核验");
  assert.equal((await invoke(workbench, save)).recordRevision, 1);
  const beforeRead = customerChecks;
  const again = await current(sidebar);
  assert.equal(again.executionId, a.executionId);
  assert.equal((await management.followups.read(sidebar, a.executionId, again)).notes, "初次保存");
  assert.equal(customerChecks - beforeRead, 1, "同一轮询只遍历一次企微客户");
  await assert.rejects(management.followups.read(sidebar, a.executionId, { ...again, targetLineId: "99" }), {
    code: "FORBIDDEN",
  });
  await assert.rejects(invoke(sidebar, input(a, "submit", 1, "过时页面")), { code: "CONFLICT" });
  assert.equal((await invoke(sidebar, input(again, "save", 1, "修改"))).recordRevision, 2);
  assert.equal((await management.followups.read(workbench, a.executionId)).notes, "修改");
  const final = input(await current(), "submit", 2, "  最终内容 ");
  assert.equal((await invoke(workbench, final)).receipt, "followup.submitted");
  assert.equal((await invoke(workbench, final)).recordRevision, 3);
  const b = await current();
  assert.equal(b.recipientRef, "ref32");
  const preview = () => request("GET", "/" + first.taskId + "/cancellation");
  const stale = await preview();
  assert.equal(stale.draftCount, 0);
  await invoke(workbench, input(b, "save", 0, "待清理"));
  const cancelPath = "/" + first.taskId + "/cancel";
  assert.equal(
    (await mint.inject({ method: "POST", url: taskPath + cancelPath, payload: stale })).statusCode,
    409,
  );
  const valid = await preview();
  assert.equal(valid.draftCount, 1);
  allowed = false;
  await assert.rejects(current(), { code: "FORBIDDEN" });
  await assert.rejects(management.followups.read(workbench, b.executionId), { code: "NOT_FOUND" });
  allowed = true;
  assert.equal((await request("POST", cancelPath, valid)).status, "cancelled");
  const d = await current();
  assert.equal(d.taskId, nextTask.taskId);
  assert.equal(d.enabled, true);
  await assert.rejects(invoke(workbench, input(b, "submit", 1, "迟到")), { code: "CONFLICT" });
  const detail = await request("GET", "/" + first.taskId);
  assert.equal(detail.stopReason, "cancelled");
  assert.equal(detail.completedCount, 1);
  assert.equal(detail.targetCount, 3);
  assert.deepEqual(
    detail.items.map((i) => i.status),
    ["completed", "cancelled", "cancelled"],
  );
  assert.equal(detail.items[0].followup.notes, "最终内容");
  assert.equal(detail.items[0].followup.needsFollowUp, false);
  assert.equal(detail.items[1].followup, undefined);
  assert(!JSON.stringify(detail).includes("待清理"));
  const lost = {
    ...base,
    pageId: workbench.pageId,
    host: "workbench",
    executionId: d.executionId,
    viewRevision: d.viewRevision,
    recordRevision: 0,
    buttonId: "submit",
    requestId: randomUUID(),
    requestDigest: "f".repeat(64),
    sessionExpiresAt: Date.now() + 60000,
  };
  const grant = await transport.executions("grant", lost);
  assert.equal((await current()).reason, "pending");
  const redeem = {
    audience: "maia-mint",
    invocationId: grant.invocationId,
    token: grant.token,
    requestDigest: lost.requestDigest,
  };
  await assert.rejects(transport.executions("redeem", { ...redeem, token: "z".repeat(43) }), {
    code: "FORBIDDEN",
  });
  const auth = await transport.executions("redeem", redeem);
  await assert.rejects(transport.executions("redeem", redeem), { code: "CONFLICT" });
  const fence = await mud.reconcileFollowup(auth);
  assert.equal(fence.receipt, "rejected");
  await transport.executions("settle", fence);
  const d2 = await current();
  assert.equal(d2.enabled, true);
  assert.equal(d2.executionId, d.executionId);
  await invoke({ ...sidebar, recipientRef: "ref34" }, input(d2, "submit", 0, "第二个待办"));
  assert.equal(await current(), undefined);
  const failed = [];
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  const [events] = await database.pool.query("SELECT fact,delivered_at FROM execution_events");
  assert.equal(events.length, 4);
  assert(events.every((e) => e.fact === "followup" && e.delivered_at !== null));
  assert.equal((await request("GET", "/" + nextTask.taskId)).status, "completed");
  // 在停止事件先到达 Stem、业务提交事实后恢复的场景中，不得释放下一待办占用。
  const partial = await publish(["41", "42"]);
  const later = await publish(["43"]);
  const submitLate = input(await current(), "submit", 0, "回执丢失前完成");
  suppressReceipt = true;
  await assert.rejects(invoke(workbench, submitLate), { code: "RESULT_UNKNOWN" });
  assert.equal((await current()).reason, "pending");
  const previewPath = "/" + partial.taskId + "/cancellation";
  await request("POST", "/" + partial.taskId + "/cancel", await request("GET", previewPath));
  assert.equal((await current()).taskId, later.taskId);
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  suppressReceipt = false;
  await queue.recover();
  assert.equal((await invoke(workbench, submitLate)).receipt, "followup.submitted");
  const corrected = await transport.executions("detail", { tenantId: "10", todoId: partial.todoId });
  assert.deepEqual(
    corrected.items.map((i) => i.status),
    ["completed", "cancelled"],
  );
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  await invoke(workbench, input(await current(), "submit", 0, "完成后继续"));
  const expiresAt = Date.now() + 2500;
  const expiring = await publish(["51", "52", "53"], { expiresAt });
  const afterExpiry = await publish(["54"]);
  await invoke(workbench, input(await current(), "submit", 0, "到期前已提交"));
  await invoke(workbench, input(await current(), "save", 0, "到期清理"));
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt - Date.now() + 10)));
  await management.recover();
  await queue.recover();
  const expired = await request("GET", "/" + expiring.taskId);
  assert.equal(expired.stopReason, "expired");
  assert.equal(expired.completedCount, 1);
  assert.equal(expired.stoppedAt, expiresAt);
  assert.deepEqual(
    expired.items.map((i) => i.status),
    ["completed", "expired", "expired"],
  );
  assert.equal((await current()).taskId, afterExpiry.taskId);
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  // 注册已经受理而响应丢失时，取消仍可清理原任务，停止通知能够被确认。
  loseRegistrationReply = true;
  await assert.rejects(
    tasks.publish(actor, {
      accountId: "14",
      templateId: "35",
      templateVersion: 1,
      targetIds: ["61"],
      requestId: randomUUID(),
    }),
    { code: "RESULT_UNKNOWN" },
  );
  loseRegistrationReply = false;
  const missing = (await request("GET", "")).items[0];
  const missingPath = "/" + missing.taskId;
  assert.equal(
    (await request("POST", missingPath + "/cancel", await request("GET", missingPath + "/cancellation")))
      .status,
    "cancelled",
  );
  await management.recover();
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  assert.equal((await current()).taskId, afterExpiry.taskId);
  const withdrawn = await current();
  customerAllowed = false;
  await assert.rejects(invoke(workbench, input(withdrawn, "submit", 0, "客户范围已撤销")), {
    code: "FORBIDDEN",
  });
  const [rows] = await pool.execute("SELECT target_line_id FROM mint_customer_followups WHERE todo_id=?", [
    afterExpiry.todoId,
  ]);
  assert.equal(rows.length, 0);
  console.log(
    "Mint / Stem 双向 HTTP、授权、双端保存与提交、撤权、停止释放、核对封闭、回执丢失、到期和事件确认通过",
  );
} finally {
  await Promise.allSettled([mint.close(), stem?.close()]);
  await Promise.allSettled([pool?.end(), database?.pool.end()]);
  for (const name of [mintDb, stemDb]) await admin.query("DROP DATABASE IF EXISTS ??", [name]);
  await admin.end();
  await rm(keys, { recursive: true, force: true });
}
