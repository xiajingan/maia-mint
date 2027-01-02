// 先构建相邻的 Mud、Stem。只连本机隔离 TiDB，不调用外部企微。
// MINT_TIDB_PORT=15400 node scripts/test-followup-services.mjs
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../../maia-stem/dist/app.js";
import { openDatabase } from "../../maia-stem/dist/db.js";
import { migrateDatabase } from "../../maia-stem/dist/migration.js";
import { createMudClient } from "../../maia-stem/dist/mud.js";
import { taskService } from "../../maia-stem/dist/task.js";
import { terminals } from "../../maia-stem/dist/schema.js";
import { graph, addSystem } from "../../maia-mud/dist/domain/action-graph.js";
import { verifiedBundle } from "../../maia-mud/dist/domain/work-package.js";
import { executionStore } from "../../maia-stem/dist/execution-store.js";
import { terminalTemplate } from "../../maia-stem/dist/execution-protocol.js";
import { createManagement } from "../../maia-mud/dist/mint/execution-management.js";
import { registerTaskRoutes } from "../../maia-mud/dist/mint/task-routes.js";
import { createTasks } from "../../maia-mud/dist/mint/tasks.js";
import { defaultPhaseRules, followupTemplate } from "../../maia-mud/dist/mint/template-operations.js";
import { createInstallRecords } from "../../maia-mud/dist/application/wecom-install-records.js";
import { acquireExecution, confirmExecution, currentExecution } from "../../maia-mud/dist/application/execution-session.js";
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
  for (const migration of ["0046_mint_tasks", "0047_mint_followups", "0050_mint_execution_progress"]) {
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
    latestExecutionTemplate: (input) => mud.latestExecutionTemplate(input),
    executionBundle: (input) => mud.executionBundle(input),
    authorizeExecution: (input) => mud.authorizeExecution(input),
    executionEvent: (input) => mud.executionEvent(input),
    reconcileFollowup: (input) => mud.reconcileFollowup(input),
  };
  stem = buildApp({
    database,
    mud: gateway,
    inboundKey,
    outboundKey,
    minimumCeltVersion: "0.3.88",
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
    terminalId: null,
    accountId: "14",
    bindingVersion: 1,
  };
  let allowed = true;
  let memberOwner = actor.userId;
  let currentRelease = 1;
  let incompatible = false;
  const customRules = {
    running: { match: "any", conditions: [{ fact: "form.ready" }, { fact: "contact.opened", componentId: "contact" }] },
    completed: { componentId: "submit", receipt: "followup.submitted" },
  };
  function publishedForm(templateVersion) {
    if (incompatible) throw new MudError("INCOMPATIBLE");
    const definition = followupTemplate();
    if (templateVersion === 6) {
      delete definition.workbenchOrder;
      definition.focusPages = [
        { id: "open", componentIds: ["contact"], advance: [{ componentId: "contact", on: "success" }] },
        { id: "edit", componentIds: ["notes", "follow", "save"], advance: [{ componentId: "save", on: "success" }] },
        { id: "confirm", componentIds: ["submit"], advance: [] },
      ];
      return { definition, templateVersion, manifestDigest: "6".repeat(64) };
    }
    if (templateVersion >= 2) {
      definition.phaseRules = structuredClone(customRules);
      if (templateVersion === 5) definition.phaseRules.running.match = "all";
      definition.components.find((component) => component.type === "input").id = "summary";
      for (const b of definition.bindings) b.inputs.notes = "summary.value";
    }
    if (templateVersion === 3 || templateVersion === 4) {
      definition.mainAction = null;
      const submit = definition.components.at(-1);
      definition.components = [definition.components.find((component) => component.type === "contact"), submit];
      definition.bindings = [definition.bindings.at(-1)];
      definition.bindings[0].inputs = { notes: "submit.label" };
      if (templateVersion === 4) {
        definition.components.push(
          { id:"phrase", type:"text", version:1, label:"短语", content:"下周跟进" },
        );
        definition.bindings[0].inputs.notes = "phrase.content";
        definition.sidebarOrder = ["phrase","contact","submit"];
      }
    }
    return { definition, templateVersion, manifestDigest: String(templateVersion).repeat(64) };
  }
  // Sign the actual system template and action graph using a throwaway test key.
  const state = { assets: [], versions: [] };
  addSystem(state);
  let chatVersion = 1;
  let chatReads = 0;
  let originalPresets = false;
  function manualChat(templateVersion) {
    const definition = structuredClone(state.versions.find(v => v.id === "25").definition);
    if (originalPresets) return { definition, templateVersion, manifestDigest: "e".repeat(64) };
    definition.name = "本人单聊 " + templateVersion;
    definition.components.unshift({ id: "title", type: "info", field: "task_name", label: "任务名称", version: 1,
      phases: ["preparing"] });
    definition.phaseRules = defaultPhaseRules(definition);
    definition.phaseRules.running.conditions.push({ fact: "contact.opened", componentId: "who" });
    definition.workbenchOrder = ["title", "who"];
    const manifestDigest = createHash("sha256").update(JSON.stringify(definition)).digest("hex");
    return { definition, templateVersion, manifestDigest };
  }
  const customized = state.versions.find(v => v.id === "34").definition;
  customized.phaseRules = customRules;
  customized.components.push({ id:"phrase", type:"text", version:1, label:"固定短语", content:"仅供页面使用" });
  customized.sidebarOrder = customized.components.map(c => c.id);
  const plan = graph(state, "11", { id: "34" });
  const candidate = plan.packageFor("10");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const bundle = verifiedBundle(
    candidate,
    sign(null, candidate.manifest, privateKey).toString("base64url"),
    publicKey,
  );
  let delivery = {
    definition: plan.version.definition,
    templateVersion: plan.version.version,
    manifestDigest: candidate.digest,
    actionId: plan.executable.pin.id,
    actionVersion: plan.executable.pin.version,
    bundle,
    tracePlan: plan.executable.trace,
  };
  let customerChecks = 0;
  let connectionChecks = 0;
  let customerAllowed = true;
  let suppressReceipt = false;
  let loseRegistrationReply = false;
  const redemptions = [];
  const management = createManagement({
    db: drizzle(pool),
    records,
    next,
    accountLabels: async (_, ids) => ids.map((accountId) => ({
      accountId, terminalId: account.terminalId ? BigInt(account.terminalId) : null,
      name: account.terminalId ? "测试终端" : null, hostname: null,
    })),
    stem: {
      ...transport,
      binding: {
        ...transport.binding,
        context: (scope) => {
          connectionChecks++;
          return transport.binding.context(scope);
        },
      },
      executions: async (operation, body) => {
        if (suppressReceipt && operation === "settle") throw new Error("模拟 Mint 写入后通知丢失");
        const response = await transport.executions(operation, body);
        if (operation === "redeem") redemptions.push({ executionId: response.executionId, executor: response.executor });
        if (loseRegistrationReply && operation === "register") throw new Error("模拟注册响应丢失");
        return response;
      },
    },
    assets: {
      resolve: async (_, id) => {
        assert.equal(id, "34");
        return delivery;
      },
      resolveStarted: async (_, id, revision, digest) => {
        assert.deepEqual([id, revision, digest], ["34", delivery.templateVersion, delivery.manifestDigest]);
        return delivery;
      },
      resolveManualStarted: async (_, pin) =>
        pin.id === "25" && pin.version <= chatVersion ? manualChat(pin.version)
        : pin.id === "34" && pin.version === delivery.templateVersion
          ? delivery
          : pin.id === "35" && pin.version <= currentRelease ? publishedForm(pin.version) : undefined,
      resolveManual: async (_, pin) => {
        if (pin.id === "25" && pin.version === undefined) {
          chatReads++;
          return manualChat(chatVersion);
        }
        return pin.id === "34" && pin.version === undefined
          ? delivery
          : pin.id === "35" && pin.version === undefined ? publishedForm(currentRelease) : undefined;
      },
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
    listAccounts: async () => [{
      accountId: account.accountId,
      terminal: account.terminalId ? { name: "测试终端" } : null,
    }],
    store: {
      transaction: (fn) =>
        fn({
          lockTerminal: async () => ({ ownerUserId: "11", accessState: "registered" }),
          accountForTerminal: async () => account,
          accountForMember: async (instanceId, contactId) =>
            instanceId === account.instanceId && contactId === account.contactId
              ? { ...account, ownerUserId: memberOwner } : undefined,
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
      targetIds,
      requestId: randomUUID(),
      ...extra,
    });
  const base = { tenantId: "10", instanceId: "12", accountId: "14", bindingVersion: 1 };
  const workbench = { ...base, pageId: "c".repeat(64), ownerUserId: "11", host: "workbench" };
  const forCustomer = (id) => ({
    ...workbench, pageId: createHash("sha256").update("sidebar:" + id).digest("hex"),
    host: "sidebar", recipientRef: "ref" + id,
  });
  const sidebar = forCustomer("31");
  const view = (page = workbench) =>
    currentExecution(
      transport.executions,
      { ...base, ...(account.terminalId && { terminalId: account.terminalId }), pageId: page.pageId },
      page.recipientRef,
    );
  const current = async (page) => (await view(page))?.form;
  const input = (t, buttonId, recordRevision, notes) => ({
    executionId: t.executionId,
    viewRevision: t.viewRevision,
    buttonId,
    recordRevision,
    requestId: randomUUID(),
    values: {
      [t.template.bindings[0].inputs.notes.split(".")[0]]: { value: notes },
      follow: { checked: false },
    },
  });
  const invoke = (scope, body) => management.followups.invoke(scope, body, Date.now() + 60000);
  async function completeChat(checkIdle) {
    const input = { templateId: "25", text: "人工交接", requestId: randomUUID() };
    const before = chatReads;
    const created = await publish(["31"], input);
    assert.equal(chatReads - before, 1, "手工发布只取一次有效模板");
    assert.deepEqual(await publish(["31"], input), created);
    assert.equal(chatReads - before, 1, "重放已接收的请求不再解析当前模板");
    const beforeDetail = connectionChecks;
    const ready = await request("GET", "/" + created.taskId);
    assert.equal(ready.status, "not_started");
    assert.equal(ready.terminalOffline, undefined);
    assert.equal(connectionChecks, beforeDetail, "本人执行与终端在线状态无关");
    await checkIdle?.();
    const first = await view();
    assert.equal(first.name, "本人单聊 " + chatVersion);
    assert.equal(first.taskId, created.taskId);
    assert.equal(first.step, "open_chat");
    assert.equal(first.text, "");
    assert.equal(first.components[0].field, "task_name");
    const run = async (item, page) => {
      const scope = { ...base, pageId: page.pageId };
      const claim = await acquireExecution(transport.executions, scope, item, randomUUID());
      await confirmExecution(transport.executions, scope, { ...item, ...claim });
      return claim;
    };
    customerAllowed = false;
    await assert.rejects(run(first, workbench), { code: "FORBIDDEN" });
    customerAllowed = true;
    const open = await run(first, workbench);
    await checkIdle?.();
    chatVersion++;
    assert.deepEqual(await publish(["31"], input), created);
    await assert.rejects(run(first, workbench), { code: "CONFLICT" });
    const mismatch = await view(forCustomer("32"));
    assert.equal(mismatch.text, "");
    assert.equal(mismatch.step, "none");
    const draft = await view(sidebar);
    assert.equal(draft.name, first.name);
    assert.equal(draft.step, "sidebar_draft");
    assert.equal(draft.text, input.text);
    const filled = await run(draft, sidebar);
    assert.equal(filled.attemptId, open.attemptId);
    assert.equal(filled.text, input.text);
    const detail = await transport.executions("detail", { tenantId: "10", todoId: created.todoId });
    assert.equal(detail.items[0].attempts.length, 1);
    assert.equal(detail.items[0].attempts[0].mode, "manual");
    assert.equal(detail.items[0].status, "completed");
    assert.equal(detail.items[0].sendStatus, "unknown");
    assert.equal(await view(), null);
    await queue.deliver(id => failed.push(id));
    assert.deepEqual(failed, []);
    const result = await request("GET", "/" + created.taskId);
    assert.equal(result.status, "completed");
    assert.equal(result.items[0].sendStatus, "unknown");
  }
  assert.deepEqual((await request("GET", "/options")).accounts, [
    { accountId: "14", label: "未关联终端", hasTerminal: false },
  ]);
  const postForm = (extra = {}) => mint.inject({
    method: "POST",
    url: taskPath,
    payload: { accountId: "14", templateId: "34", targetIds: ["31"], requestId: randomUUID(), ...extra },
  });
  assert.equal((await postForm({ followupMode: "automatic" })).statusCode, 400);
  memberOwner = "22";
  assert.equal((await postForm()).statusCode, 404);
  memberOwner = actor.userId;
  const first = await publish(["31", "32", "33"]);
  const nextTask = await publish(["34"]);
  const initial = await request("GET", "/" + first.taskId);
  assert.equal(initial.followupMode, "manual");
  assert.equal(initial.accountLabel, "未关联终端");
  assert.equal(initial.status, "not_started");
  assert.deepEqual(initial.items.map((item) => item.status), ["not_started", "not_started", "not_started"]);
  const contact = await current();
  assert.deepEqual(contact.template.workbenchOrder, ["contact"]);
  const a = await current(sidebar);
  assert.equal(a.taskId, first.taskId);
  assert.equal(a.recipientRef, "ref31");
  assert.equal(a.enabled, true);
  const wrong = { ...sidebar, recipientRef: "ref33" };
  assert.equal((await current(wrong)).enabled, false);
  await assert.rejects(invoke(wrong, input(a, "save", 0, "越权")), { code: "FORBIDDEN" });
  const save = input(a, "save", 0, "初次保存");
  await assert.rejects(invoke(workbench, save), { code: "FORBIDDEN" });
  const beforeWrite = customerChecks;
  assert.deepEqual(await invoke(sidebar, save), { receipt: "followup.saved", recordRevision: 1 });
  assert.deepEqual(redemptions.at(-1), { executionId: a.executionId, executor: "manual" });
  assert.equal(customerChecks - beforeWrite, 1, "每次写入在兑换前只进行一次实时客户核验");
  assert.equal((await invoke(sidebar, save)).recordRevision, 1);
  currentRelease = 2; // A already saved a draft. B has not started.
  const beforeRead = customerChecks;
  const again = await current(sidebar);
  assert.equal(again.executionId, a.executionId);
  assert.equal(again.template.templateVersion, 1);
  assert.deepEqual(again.template.phaseRules, defaultPhaseRules(again.template));
  assert.equal((await management.followups.read(sidebar, a.executionId, again)).notes, "初次保存");
  assert.equal(customerChecks - beforeRead, 0, "读取冻结目标的草稿不重复访问企微客户目录");
  await assert.rejects(management.followups.read(sidebar, a.executionId, { ...again, targetLineId: "99" }), {
    code: "FORBIDDEN",
  });
  await assert.rejects(invoke(sidebar, input(a, "submit", 1, "过时页面")), { code: "CONFLICT" });
  assert.equal((await invoke(sidebar, input(again, "save", 1, "修改"))).recordRevision, 2);
  assert.equal((await management.followups.read(sidebar, a.executionId)).notes, "修改");
  const final = input(await current(sidebar), "submit", 2, "  最终内容 ");
  await assert.rejects(invoke(workbench, final), { code: "FORBIDDEN" });
  assert.equal((await invoke(sidebar, final)).receipt, "followup.submitted");
  assert.equal((await invoke(sidebar, final)).recordRevision, 3);
  incompatible = true;
  await assert.rejects(current(), { code: "INCOMPATIBLE" });
  incompatible = false;
  const bPage = forCustomer("32");
  const b = await current(bPage);
  assert.equal(b.recipientRef, "ref32");
  assert.equal(b.template.templateVersion, 2);
  assert.deepEqual(b.template.phaseRules, customRules);
  assert.equal(b.template.bindings[0].inputs.notes, "summary.value");
  const preview = () => request("GET", "/" + first.taskId + "/cancellation");
  const stale = await preview();
  assert.equal(stale.draftCount, 0);
  await invoke(bPage, input(b, "save", 0, "待清理"));
  const cancelPath = "/" + first.taskId + "/cancel";
  assert.equal(
    (await mint.inject({ method: "POST", url: taskPath + cancelPath, payload: stale })).statusCode,
    409,
  );
  const valid = await preview();
  assert.equal(valid.draftCount, 1);
  allowed = false;
  await assert.rejects(current(), { code: "FORBIDDEN" });
  await assert.rejects(management.followups.read(bPage, b.executionId), { code: "NOT_FOUND" });
  allowed = true;
  assert.equal((await request("POST", cancelPath, valid)).status, "cancelled");
  const dPage = forCustomer("34");
  const d = await current(dPage);
  assert.equal(d.taskId, nextTask.taskId);
  assert.equal(d.enabled, true);
  await assert.rejects(invoke(bPage, input(b, "submit", 1, "迟到")), { code: "CONFLICT" });
  const detail = await request("GET", "/" + first.taskId);
  assert.equal(detail.stopReason, "cancelled");
  assert(!("templateVersion" in detail));
  assert.equal(detail.followupMode, "manual");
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
    pageId: dPage.pageId,
    host: dPage.host,
    recipientRef: dPage.recipientRef,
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
  assert.equal(auth.executor, "manual");
  await assert.rejects(transport.executions("redeem", redeem), { code: "CONFLICT" });
  const fence = await mud.reconcileFollowup(auth);
  assert.equal(fence.receipt, "rejected");
  await transport.executions("settle", fence);
  const d2 = await current(dPage);
  assert.equal(d2.enabled, true);
  assert.equal(d2.executionId, d.executionId);
  await invoke(dPage, input(d2, "submit", 0, "第二个待办"));
  assert.equal(await current(), undefined);
  const failed = [];
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  const [events] = await database.pool.query("SELECT fact,delivered_at FROM execution_events");
  assert.equal(events.filter(e => e.fact === "followup").length, 4);
  assert.equal(events.filter(e => e.fact === "progress").length, 10);
  assert(events.every(e => e.delivered_at !== null));
  assert.equal((await request("GET", "/" + nextTask.taskId)).status, "completed");
  // 在停止事件先到达 Stem、业务提交事实后恢复的场景中，不得释放下一待办占用。
  const partial = await publish(["41", "42"]);
  const later = await publish(["43"]);
  const partialPage = forCustomer("41");
  const submitLate = input(await current(partialPage), "submit", 0, "回执丢失前完成");
  suppressReceipt = true;
  await assert.rejects(invoke(partialPage, submitLate), { code: "RESULT_UNKNOWN" });
  assert.equal((await current()).reason, "pending");
  const previewPath = "/" + partial.taskId + "/cancellation";
  await request("POST", "/" + partial.taskId + "/cancel", await request("GET", previewPath));
  assert.equal((await current()).taskId, later.taskId);
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  suppressReceipt = false;
  await queue.recover();
  assert.equal((await invoke(partialPage, submitLate)).receipt, "followup.submitted");
  const corrected = await transport.executions("detail", { tenantId: "10", todoId: partial.todoId });
  assert.deepEqual(
    corrected.items.map((i) => i.status),
    ["completed", "cancelled"],
  );
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  const submitFor = async (id, notes, button = "submit") => {
    const page = forCustomer(id);
    return invoke(page, input(await current(page), button, 0, notes));
  };
  await submitFor("43", "完成后继续");
  const expiresAt = Date.now() + 2500;
  const expiring = await publish(["51", "52", "53"], { expiresAt });
  const afterExpiry = await publish(["54"]);
  await submitFor("51", "到期前已提交");
  await submitFor("52", "到期清理", "save");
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
  const withdrawnPage = forCustomer("54");
  const withdrawn = await current(withdrawnPage);
  customerAllowed = false;
  await assert.rejects(invoke(withdrawnPage, input(withdrawn, "submit", 0, "客户范围已撤销")), {
    code: "FORBIDDEN",
  });
  const [rows] = await pool.execute("SELECT target_line_id FROM mint_customer_followups WHERE todo_id=?", [
    afterExpiry.todoId,
  ]);
  assert.equal(rows.length, 0);
  customerAllowed = true;
  const previousPath = "/" + afterExpiry.taskId;
  await request("POST", previousPath + "/cancel", await request("GET", previousPath + "/cancellation"));
  // 同一个预置模板在未关联终端时只提供人工提交，不需要 Celt 租约。
  const manualPreset = await publish(["31"], { templateId: "34" });
  const manualView = await view(sidebar);
  assert.equal(manualView.automatic, false);
  assert.equal(manualView.form.taskId, manualPreset.taskId);
  assert.equal(manualView.form.template.mode, "manual");
  assert.equal(manualView.form.template.actionId, undefined);
  assert.deepEqual(manualView.form.template.workbenchOrder, ["contact"]);
  assert.deepEqual(manualView.form.template.sidebarOrder, customized.sidebarOrder);
  const manualInput = input(manualView.form, "submit", 0, "无终端跟进");
  assert.equal((await invoke(sidebar, manualInput)).receipt, "followup.submitted");
  assert.deepEqual(redemptions.at(-1), { executionId: manualView.form.executionId, executor: "manual" });
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  assert.equal((await request("GET", "/" + manualPreset.taskId)).status, "completed");
  assert.equal(await current(), undefined);
  await completeChat();
  // A matched sidebar alone is insufficient when the template also requires
  // an opening interaction. Never carry A's interaction forward to B.
  currentRelease = 5;
  const gated = await publish(["31", "32"]);
  for (const page of [sidebar, bPage]) {
    const preparing = await current();
    assert.equal(preparing.taskId, gated.taskId);
    assert.equal(preparing.contactOpened, false);
    const locked = await current(page);
    assert.equal(locked.enabled, false);
    await assert.rejects(invoke(page, input(locked, "submit", 0, "未打开会话")), { code: "FORBIDDEN" });
    const interaction = {
      ...base, pageId: workbench.pageId, host: workbench.host, executionId: preparing.executionId,
      viewRevision: preparing.viewRevision, componentId: "contact", result: "contact.opened",
    };
    await assert.rejects(transport.executions("interaction", { ...interaction, componentId: "save" }), {
      code: "FORBIDDEN",
    });
    assert.deepEqual(await transport.executions("interaction", interaction), { accepted: true });
    assert.equal((await current()).enabled, false);
    const ready = await current(page);
    assert.equal(ready.contactOpened, true);
    assert.equal(ready.enabled, true);
    assert.equal((await invoke(page, input(ready, "save", 0, "本轮草稿"))).receipt, "followup.saved");
    const resumed = await current(page);
    assert.equal(resumed.contactOpened, true);
    assert.equal(resumed.enabled, true);
    assert.equal((await invoke(page, input(resumed, "submit", 1, "已按条件打开会话"))).receipt, "followup.submitted");
    await assert.rejects(transport.executions("interaction", interaction), { code: "CONFLICT" });
  }
  await queue.deliver(id => failed.push(id));
  assert.deepEqual(failed, []);
  assert.equal((await request("GET", "/" + gated.taskId)).status, "completed");
  account.terminalId = "13";
  assert.deepEqual((await request("GET", "/options")).accounts, [
    { accountId: "14", label: "测试终端", hasTerminal: true },
  ]);
  // 有终端仍可在自动动作开始前人工提交。结算成功后下一任务可直接领取。
  const replaced = await publish(["31"], { templateId: "34" });
  const auto = await publish(["31"], { templateId: "34" });
  const waiting = await request("GET", "/" + replaced.taskId);
  assert.equal(waiting.followupMode, "automatic");
  assert.equal(waiting.status, "not_started");
  assert.equal(waiting.accountLabel, "测试终端");
  const human = await view(sidebar);
  assert.equal(human.automatic, false);
  assert.equal(human.form.taskId, replaced.taskId);
  assert.equal(human.form.enabled, true);
  const replacement = input(human.form, "submit", 0, "人工先完成");
  replacement.values.follow.checked = true;
  await assert.rejects(invoke(workbench, replacement), { code: "FORBIDDEN" });
  await assert.rejects(invoke(wrong, replacement), { code: "FORBIDDEN" });
  const completed = await invoke(sidebar, replacement);
  assert.deepEqual(completed, { receipt: "followup.submitted", recordRevision: 1 });
  assert.deepEqual(redemptions.at(-1), { executionId: human.form.executionId, executor: "manual" });
  assert.deepEqual(await invoke(sidebar, replacement), completed);
  const replacedDetail = await request("GET", "/" + replaced.taskId);
  assert.equal(replacedDetail.status, "completed");
  assert.equal(replacedDetail.completedCount, 1);
  assert.equal(replacedDetail.items[0].followup.notes, "人工先完成");
  assert.equal(replacedDetail.items[0].followup.needsFollowUp, true);
  const settled = await transport.executions("detail", { tenantId: "10", todoId: replaced.todoId });
  assert.equal(settled.items[0].status, "completed");
  const before = await current();
  assert.equal(before.taskId, auto.taskId);
  assert.equal(before.enabled, false);
  const notes = "【自动测试】侧栏填写样例";
  await assert.rejects(invoke(workbench, input(before, "submit", 0, notes)), { code: "FORBIDDEN" });
  const deviceToken = randomBytes(32).toString("hex");
  const header = "Bearer " + deviceToken;
  const generation = createHash("sha256").update(deviceToken).digest("hex");
  const observedAt = Date.now();
  const sample = (value) => ({ generation, observedAt, value });
  const binding = { accountId: "14", bindingVersion: 1 };
  await database.db.insert(terminals).values({
    tenantId: 10n,
    terminalId: 13n,
    generation,
    sessionExpiresAt: observedAt + 900000,
    sequence: 1,
    lastSeenAt: observedAt,
    celtVersion: "0.3.88",
    capabilities: ["action.flow.v2", "wecom.send_message", "wecom.sidebar_draft.v2"],
    runtimeObservation: sample({ state: "passed", reason: "none" }),
    wecomLoginObservation: sample({ state: "signed_in" }),
    accountObservation: sample({ ...binding, state: "signed_in" }),
    verifiedAccount: { ...binding, generation, operationId: "933" },
  });
  const device = taskService(
    database,
    mud,
    {
      deviceSession: async () => (await database.readiness({ tenantId: "10", terminalIds: ["13"] }))[0],
      currentRegistration: async () => ({
        tenantId: "10",
        terminalId: "13",
        registered: true,
        binding,
        configuration: null,
      }),
    },
    (v) => v === "0.3.88",
    Date.now,
    next,
  );
  const manualBeforeClaim = await current(sidebar);
  assert.equal(manualBeforeClaim.enabled, true);
  const { lease } = await device.claim(header);
  assert.equal(lease.taskId, auto.taskId);
  const pending = await current(sidebar);
  assert.equal(pending.executionId, lease.executionId);
  assert.equal(pending.enabled, false);
  await assert.rejects(invoke(sidebar, input(manualBeforeClaim, "submit", 0, "旧页面人工提交")), {
    code: "CONFLICT",
  });
  assert.deepEqual(lease.bundle, bundle);
  assert.equal(lease.template.actionId, "35");
  assert.equal(lease.template.manifestDigest, candidate.digest);
  assert.equal(lease.template.sidebarOrder, undefined);
  assert.equal(lease.template.phaseRules, undefined);
  assert.deepEqual(before.template.phaseRules, customRules);
  assert.equal(lease.template.components.at(-1).content, undefined);
  assert.equal(before.template.components.at(-1).content, "仅供页面使用");
  assert.deepEqual(before.template.sidebarOrder, customized.sidebarOrder);
  const { taskId, todoId, executionId, attemptId, dispatchSeq, leaseToken } = lease;
  const receipt = { taskId, todoId, executionId, attemptId, dispatchSeq, leaseToken };
  assert.equal((await device.start(header, receipt)).accepted, true);
  const activeView = await view(sidebar);
  assert.equal(activeView.automatic, true);
  const active = activeView.form;
  assert.equal(active.enabled, true);
  await assert.rejects(invoke(workbench, input(active, "submit", 0, notes)), { code: "FORBIDDEN" });
  await assert.rejects(invoke(wrong, input(active, "submit", 0, notes)), { code: "FORBIDDEN" });
  await assert.rejects(invoke(sidebar, input(active, "save", 0, notes)), { code: "FORBIDDEN" });
  const complete = input(active, "submit", 0, notes);
  // The desktop click may reach Stem before the browser issues its request.
  await device.result(header, { ...receipt, outcome: "succeeded" });
  assert.equal((await request("GET", "/" + auto.taskId)).completedCount, 0);
  await invoke(sidebar, complete);
  assert.deepEqual(redemptions.at(-1), { executionId: active.executionId, executor: "celt" });
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  const outcome = await request("GET", "/" + auto.taskId);
  assert.equal(outcome.completedCount, 1);
  assert.equal(outcome.items[0].followup.notes, notes);
  assert.equal(outcome.items[0].followup.needsFollowUp, false);
  assert.equal(await current(), undefined);
  // A failure before the first step is definitive. B must be claimable even
  // before Mint consumes A's outbox, and only the actual H5 receipt completes B.
  const pair = await publish(["31","32"], {templateId:"34"});
  const pairDetail = () => request("GET","/"+pair.taskId);
  const startNext = async (task = pair) => {
    const { lease } = await device.claim(header);
    assert.equal(lease.taskId,task.taskId);
    const {taskId,todoId,executionId,attemptId,dispatchSeq,leaseToken} = lease;
    const id = {taskId,todoId,executionId,attemptId,dispatchSeq,leaseToken};
    assert.equal((await device.start(header,id)).accepted,true);
    return id;
  };
  const firstAttempt = await startNext();
  await queue.deliver((id) => failed.push(id));
  assert.equal((await pairDetail()).items[0].status,"running");
  const failure = {...firstAttempt, outcome:"failed", steps:[]};
  await device.result(header, failure);
  const nextAttempt = await startNext();
  assert.notEqual(firstAttempt.executionId,nextAttempt.executionId);
  const nextForm = await current(bPage);
  assert.equal(nextForm.recipientRef,"ref32");
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  const running = await pairDetail();
  assert.equal(running.status,"running");
  assert.equal(running.failedCount,1);
  assert.equal(running.reviewCount,0);
  assert.deepEqual(running.items.map(x => x.status),["failed","running"]);
  assert.equal(running.items[0].reason,"before_steps");
  await invoke(bPage,input(nextForm,"submit",0,notes));
  await device.result(header, {...nextAttempt, outcome:"succeeded"});
  await queue.deliver((id) => failed.push(id));
  assert.deepEqual(failed, []);
  const partialSuccess = await pairDetail();
  assert.equal(partialSuccess.status,"partial_success");
  assert.equal(partialSuccess.completedCount,1);
  assert.equal(partialSuccess.failedCount,1);
  assert.deepEqual(partialSuccess.items.map(x => x.status),["failed","completed"]);
  assert.equal((await mint.inject({ method:"GET", url:taskPath+"/"+pair.taskId+"/cancellation" })).statusCode,409);
  assert.equal((await device.claim(header)).lease,null);
  // Keep progress in the Stem outbox until cancellation is committed in Mint.
  const delayed = await publish(["31","32"], { templateId:"34" });
  const delayedAttempt = await startNext(delayed);
  await device.result(header, {...delayedAttempt, outcome:"failed", steps:[]});
  const delayedPath = "/" + delayed.taskId;
  const impact = await request("GET", delayedPath + "/cancellation");
  await request("POST", delayedPath + "/cancel", impact);
  const stoppedBeforeReceipt = await request("GET", delayedPath);
  assert.equal(stoppedBeforeReceipt.status,"cancelled");
  assert.equal(stoppedBeforeReceipt.failedCount,0);
  await queue.deliver(id => failed.push(id));
  assert.deepEqual(failed, []);
  const enriched = await request("GET", delayedPath);
  assert.equal(enriched.status,"cancelled");
  assert.equal(enriched.stoppedAt,stoppedBeforeReceipt.stoppedAt);
  assert.equal(enriched.failedCount,1);
  assert.deepEqual(enriched.items.map(x => x.status),["failed","cancelled"]);
  assert.equal(enriched.items[0].reason,"before_steps");
  assert.equal((await device.claim(header)).lease,null);
  // A legacy published form can be read as a snapshot, but cannot start
  // a new task, even when the account has no terminal.
  for (const terminalId of ["13", null]) {
    account.terminalId = terminalId;
    for (currentRelease of [3, 4]) {
      await assert.rejects(tasks.publish(actor, {
        accountId: "14", templateId: "35", targetIds: ["31"], requestId: randomUUID(),
      }), { code: "INCOMPATIBLE" });
    }
  }
  await completeChat(async () => assert.equal((await device.claim(header)).lease, null));
  // Editing in one document and confirming in another must preserve only the
  // values that the frozen binding consumes. A lost acknowledgement may be
  // checked again with the original request, never replayed for another target.
  currentRelease = 6;
  const focusedTask = await publish(["31", "32"]);
  const openFocused = async (page, item) => {
    const trigger = {
      ...base, pageId: page.pageId, host: page.host, executionId: item.executionId,
      viewRevision: item.viewRevision, componentId: "contact", result: "success",
      fromPageId: item.focusPageId, values: {},
    };
    assert.deepEqual(await transport.executions("interaction", trigger), { accepted: true });
    await assert.rejects(transport.executions("interaction", trigger), { code: "CONFLICT" });
  };
  const p1 = await current();
  assert.equal(p1.focusPageId, "open");
  await assert.rejects(invoke(workbench, input(p1, "submit", 0, "绕过页面")), { code: "FORBIDDEN" });
  await openFocused(workbench, p1);
  const p2 = await current(sidebar);
  assert.equal(p2.focusPageId, "edit");
  const focusedSave = input(p2, "save", 0, "  前页记录  ");
  suppressReceipt = true;
  await assert.rejects(invoke(sidebar, focusedSave), { code: "RESULT_UNKNOWN" });
  suppressReceipt = false;
  assert.equal((await invoke(sidebar, focusedSave)).receipt, "followup.saved");
  const p3 = await current();
  assert.equal(p3.focusPageId, "confirm");
  assert.deepEqual(p3.focusValues, { "notes.value": "  前页记录  ", "follow.checked": false });
  assert.deepEqual(await management.followups.read(workbench, p3.executionId, p3),
    { notes: "  前页记录  ", needsFollowUp: false, recordRevision: 1 });
  await assert.rejects(invoke(workbench, input(p3, "submit", 1, "篡改记录")), { code: "CONFLICT" });
  const retryView = await current();
  assert.equal(retryView.focusPageId, "confirm");
  assert.equal((await invoke(workbench, input(retryView, "submit", 1, "  前页记录  "))).receipt, "followup.submitted");
  const other = await current();
  assert.equal(other.focusPageId, "open");
  assert.equal(other.recipientRef, "ref32");
  assert.deepEqual(other.focusValues, {});
  await openFocused(workbench, other);
  const edit = await current();
  assert.equal((await invoke(workbench, input(edit, "save", 0, "第二项"))).receipt, "followup.saved");
  const confirm = await current(bPage);
  await assert.rejects(invoke(sidebar, input(confirm, "submit", 1, "第二项")), { code: "FORBIDDEN" });
  assert.equal((await invoke(bPage, input(confirm, "submit", 1, "第二项"))).receipt, "followup.submitted");
  assert.equal(await current(), undefined);
  assert.deepEqual((await request("GET", "/" + focusedTask.taskId)).items.map(i => i.followup.notes), ["前页记录", "第二项"]);
  await queue.deliver(id => failed.push(id));

  // The original preset is still signed as published. Only new registrations
  // and their views receive the ordered pages.
  originalPresets = true;
  const originalState = { assets: [], versions: [] };
  addSystem(originalState);
  const originalPlan = graph(originalState, "11", { id: "34" });
  const originalCandidate = originalPlan.packageFor("10");
  delivery = {
    definition: originalPlan.version.definition, templateVersion: originalPlan.version.version,
    manifestDigest: originalCandidate.digest, actionId: originalPlan.executable.pin.id,
    actionVersion: originalPlan.executable.pin.version,
    bundle: verifiedBundle(originalCandidate,
      sign(null, originalCandidate.manifest, privateKey).toString("base64url"), publicKey),
    tracePlan: originalPlan.executable.trace,
  };
  const presetChat = await publish(["31"], { templateId: "25", text: "受限正文" });
  const launch = async (page, step) => {
    const scope = { ...base, pageId: page.pageId };
    const claim = await acquireExecution(transport.executions, scope, step, randomUUID());
    await confirmExecution(transport.executions, scope, { ...step, ...claim });
  };
  const contactView = await view();
  assert.equal(contactView.focusPageId, "p1");
  const chatItem = (await transport.executions("current", { ...base, host: workbench.host, pageId: workbench.pageId })).displayItem;
  assert.deepEqual(terminalTemplate(chatItem.template).components, manualChat(chatVersion).definition.components);
  await launch(workbench, contactView);
  assert.equal((await view()).focusPageId, "p2");
  assert.equal((await view()).text, "");
  assert.equal((await view(wrong)).text, "");
  const chatBody = await view(sidebar);
  assert.equal(chatBody.text, "受限正文");
  assert.equal(chatBody.componentId, "body");
  await launch(sidebar, chatBody);
  assert.equal(await view(), null);
  await queue.deliver(id => failed.push(id));
  assert.equal((await request("GET", "/" + presetChat.taskId)).status, "completed");

  account.terminalId = "13";
  const presetForm = await publish(["31"], { templateId: "34" });
  const { lease: presetLease } = await device.claim(header);
  assert.equal(presetLease.taskId, presetForm.taskId);
  assert.equal(presetLease.template.manifestDigest, delivery.manifestDigest);
  assert.deepEqual(presetLease.bundle, delivery.bundle);
  assert.deepEqual(presetLease.template.components, delivery.definition.components);
  assert.equal(presetLease.template.focusPages, undefined);
  const presetReceipt = {
    taskId: presetLease.taskId, todoId: presetLease.todoId, executionId: presetLease.executionId, attemptId: presetLease.attemptId,
    dispatchSeq: presetLease.dispatchSeq, leaseToken: presetLease.leaseToken,
  };
  await device.start(header, presetReceipt);
  const presetStart = await current();
  assert.equal(presetStart.focusPageId, "p1");
  await openFocused(workbench, presetStart);
  const presetEdit = await current();
  assert.equal(presetEdit.focusPageId, "p2");
  await invoke(workbench, input(presetEdit, "submit", 0, notes));
  await device.result(header, { ...presetReceipt, outcome: "succeeded" });
  await queue.deliver(id => failed.push(id));
  assert.equal((await request("GET", "/" + presetForm.taskId)).status, "completed");
  assert.equal(await view(), null);
  assert.deepEqual(failed, []);
  console.log(
    "Mint / Stem 跨端焦点、前页冻结字段、预置签名投影、单聊与跟进、人工与自动互斥、换版、撤权、取消、回执恢复、到期、部分完成和事件确认通过",
  );
} finally {
  await Promise.allSettled([mint.close(), stem?.close()]);
  await Promise.allSettled([pool?.end(), database?.pool.end()]);
  for (const name of [mintDb, stemDb]) await admin.query("DROP DATABASE IF EXISTS ??", [name]);
  await admin.end();
  await rm(keys, { recursive: true, force: true });
}
