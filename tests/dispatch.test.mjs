import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Redis } from "ioredis";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createInstallRecords } from "../src/application/wecom-install-records.js";
import { createSecretCipher } from "../src/infrastructure/wecom/secrets.js";
import { createWorkbenchAccountProofs } from "../src/infrastructure/wecom/account-proofs.js";
import { MudError } from "../src/domain/errors.js";
import { safeError } from "../src/http/errors.js";
import { registerFixedTaskRoutes, withSendStatus } from "../src/mint/routes.js";
import { redisActiveTodos } from "../src/mint/active-store.js";
import { createFixedChatHandoff, pageCompletion } from "../src/mint/fixed-chat-handoff.js";

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 20000 }).trim();
let container, redis;
beforeAll(async () => {
  container = docker("run", "--rm", "-d", "-p", "127.0.0.1::6379", "redis:8.10.2-alpine");
  const port = Number(docker("port", container, "6379/tcp").split(":").at(-1));
  redis = new Redis({ host: "127.0.0.1", port, maxRetriesPerRequest: 4 });
  await redis.ping();
}, 30000);
afterAll(() => {
  redis?.disconnect();
  if (container) docker("rm", "-f", container);
}, 30000);
const scope = { tenantId: "11", accountId: "22", terminalId: "33", instanceId: "44", bindingVersion: 2 };
const code = () => randomBytes(16).toString("hex");
function event(fields = {}) {
  return {
    ...scope,
    executionId: "9007199254740992",
    taskId: "66",
    todoId: "77",
    targetId: "88",
    recipientRef: "external-A",
    text: "新春快乐",
    version: 2,
    type: "send_message",
    stage: "preparing",
    expiresAt: Date.now() + 60_000,
    ...fields,
  };
}
function fixture({ onTestFinished }, clock = Date.now) {
  const prefix = randomUUID() + ":";
  let id = 0;
  const records = createInstallRecords({
    cipher: createSecretCipher(new Map([["1", randomBytes(32)]])),
    activeKeyVersion: "1",
    ids: { next: async () => String(++id) },
  });
  const active = redisActiveTodos(redis, prefix, records);
  const completed = [];
  const handoff = createFixedChatHandoff(
    createWorkbenchAccountProofs(redis, prefix),
    records,
    async (target) => target.recipientRef.startsWith("external-"),
    clock,
    pageCompletion(active, { completePage: async value => { completed.push(value); } }),
  );
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  app.setErrorHandler((error, req, reply) => {
    const {
      status,
      body: { code, requestId },
    } = safeError(error.validation ? new MudError("INVALID_INPUT") : error, req.id);
    reply.code(status).send({ code, requestId });
  });
  const token = "Bearer " + code();
  const stem = {
    async authorizeEntity(header) {
      if (header !== "Bearer entity") throw new MudError("UNAUTHENTICATED");
      const { instanceId, ...binding } = scope;
      return binding;
    },
    async authorize(header, permission) {
      if (header !== token || permission !== "task:authority") throw new MudError("UNAUTHENTICATED");
    },
  };
  registerFixedTaskRoutes(
    app,
    async () => {
      throw new Error("unexpected browser request");
    },
    undefined,
    undefined,
    stem,
    handoff,
    active,
  );
  onTestFinished(() => app.close());
  const post = (path, payload, authorization = token) =>
    app.inject({
      method: "POST",
      url: "/internal/mint/v1/" + path,
      headers: { authorization },
      payload,
    });
  const query = (payload, authorization = "Bearer entity") =>
    app.inject({ method: "POST", url: "/api/mint/v1/entity-state", headers: { authorization }, payload });
  return { active, handoff, post, prefix, query, completed };
}

test("TC-002 两个内部交接入口拒绝未授权和数值型 ID", async (context) => {
  const { post, active } = fixture(context);
  const dispatch = event({ executionId: 999 });
  const { taskId, todoId, text, version, type, stage, ...target } = dispatch;
  for (const [path, payload] of [
    ["dispatch", { dispatch, code: code() }],
    ["active-todos", { phase: "prepare", target, code: code() }],
  ]) {
    expect((await post(path, payload, "Bearer unknown")).statusCode).toBe(401);
    expect((await post(path, payload)).statusCode).toBe(400);
  }
  expect(await active.current(scope)).toEqual({ currentTask: null });
});
test("TC-002 重领沿用同一张开聊凭证，回执仅限原页面，填入阶段独立授权", async (context) => {
  const { post, handoff, active } = fixture(context);
  const dispatch = event();
  const opening = { dispatch, code: code() };
  for (let delivery = 0; delivery < 2; delivery++) {
    const result = await post("dispatch", opening);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ state: "waiting" });
  }
  expect((await active.current(scope)).currentTask).toMatchObject({
    stage: "preparing",
    executionId: dispatch.executionId,
  });
  const { taskId, todoId, text, version, type, stage, ...target } = dispatch;
  const observe = { target, code: opening.code, phase: "observe" };
  const receipt = await handoff.launch(opening.code, "browser", target);
  await expect(handoff.confirm(opening.code, "other", receipt)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await handoff.confirm(opening.code, "browser", receipt);
  expect((await post("active-todos", observe)).json()).toEqual({ state: "opened" });
  expect((await post("dispatch", opening)).statusCode).toBe(200);
  expect(await handoff.forExecution(target.executionId, undefined, true)).toBeUndefined();
  const running = { dispatch: { ...dispatch, stage: "running" }, code: code() };
  expect((await post("dispatch", running)).statusCode).toBe(200);
  expect(await handoff.forExecution(target.executionId, "sidebar_draft", true)).toBe(running.code);
  expect((await post("dispatch", opening)).statusCode).toBe(409);
  expect((await active.current(scope)).currentTask.stage).toBe("running");
  const close = { dispatch: { ...dispatch, stage: "closed" }, code: code() };
  expect((await post("dispatch", close)).statusCode).toBe(200);
  expect((await post("dispatch", close)).statusCode).toBe(200);
  expect((await post("dispatch", running)).statusCode).toBe(409);
  expect(await active.current(scope)).toEqual({ currentTask: null });
});

test("TC-002 内部联系人和旧版动作均无侧栏填入许可", async (context) => {
  const { post, active } = fixture(context);
  for (const override of [{ recipientRef: "internal-member" }, { version: 1 }]) {
    const dispatch = event({ stage: "running", ...override });
    expect((await post("dispatch", { dispatch, code: code() })).statusCode).toBe(403);
  }
  expect(await active.current(scope)).toEqual({ currentTask: null });
});

test("TC-001 Redis 并发认领按完整执行号排序，旧结束不清除新账号或新绑定", async (context) => {
  const { active, prefix } = fixture(context);
  const a = event(),
    b = event({ executionId: "9007199254740993", recipientRef: "external-B", todoId: "78" });
  const other = event({ accountId: "23", recipientRef: "external-C" });
  const tenant = event({ tenantId: "12", recipientRef: "external-D" });
  await Promise.all([active.sync(a), active.sync(b), active.sync(other), active.sync(tenant)]);
  expect(await active.sync({ ...a, stage: "closed" })).toBe(false);
  expect(await active.sync({ ...b, stage: "closed", text: "更改内容" })).toBe(false);
  expect((await active.current(scope)).currentTask.recipientRef).toBe("external-B");
  const slot = prefix + "mint:active:11:22";
  expect(await redis.get(slot)).not.toContain(b.text);
  const ttl = await redis.pttl(slot);
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(150_000);
  const next = event({ bindingVersion: 3, terminalId: "34", executionId: "101" });
  expect(await active.sync(next)).toBe(true);
  expect(await active.sync({ ...b, stage: "running" })).toBe(false);
  expect(await active.current(scope)).toEqual({ currentTask: null });
  expect((await active.current(next)).currentTask.executionId).toBe("101");
  expect((await active.current(other)).currentTask.recipientRef).toBe("external-C");
  expect((await active.current(tenant)).currentTask.recipientRef).toBe("external-D");
});

test("TC-001 租约截止立即空读，过期或超时长的事件不能覆盖当前待办", async (context) => {
  const { active } = fixture(context);
  const short = event({ expiresAt: Date.now() + 250 });
  expect(await active.sync(short)).toBe(true);
  expect(await active.sync(event({ executionId: "9007199254740994", expiresAt: Date.now() + 180_000 }))).toBe(
    false,
  );
  expect((await active.current(scope)).currentTask.executionId).toBe(short.executionId);
  await new Promise((resolve) => setTimeout(resolve, 260));
  expect(await active.current(scope)).toEqual({ currentTask: null });
  expect(await active.sync(short)).toBe(false);
});

test("TC-002 派发超过 45 秒仍能领取未使用入口，重领不延长原租约", async (context) => {
  let now = Date.now();
  const { post, handoff } = fixture(context, () => now);
  const dispatch = event({ expiresAt: now + 120_000 });
  const message = { dispatch, code: code() };
  expect((await post("dispatch", message)).statusCode).toBe(200);
  now += 45_001;
  expect(await handoff.forExecution(dispatch.executionId, undefined, true)).toBe(message.code);
  expect((await post("dispatch", message)).statusCode).toBe(200);
  now = dispatch.expiresAt;
  expect(await handoff.forExecution(dispatch.executionId)).toBeUndefined();
});

test("TC-003 绑定密钥只读当前执行的登记回执，不能变更或重建锚点", async context => {
  const { post, handoff, query } = fixture(context);
  const dispatch = event();
  const request = { endpoint: "mint.open_chat.v1", executionId: dispatch.executionId, code: code() };
  expect((await query(request, "Bearer wrong")).statusCode).toBe(401);
  expect((await query({ ...request, phase: "prepare" })).statusCode).toBe(400);
  expect((await query({ ...request, endpoint: "https://unregistered.invalid" })).statusCode).toBe(400);
  expect((await query(request)).statusCode).toBe(403);
  expect((await post("dispatch", { dispatch, code: request.code })).statusCode).toBe(200);
  for (const change of [{ executionId: "55" }, { code: code() }, { endpoint: "mint.sidebar_draft.v1" }])
    expect((await query({ ...request, ...change })).statusCode).toBe(403);
  const response = await query(request);
  expect(response.headers["cache-control"]).toContain("no-store");
  expect(response.json()).toEqual({ code: request.code, state: "waiting" });
  const { target } = await handoff.find(request.code);
  const receipt = await handoff.launch(request.code, "browser", target);
  await handoff.confirm(request.code, "browser", receipt);
  expect((await query(request)).json()).toEqual({ code: request.code, state: "opened" });
  expect((await post("dispatch", { dispatch: { ...dispatch, stage: "closed" }, code: code() })).statusCode).toBe(200);
  expect((await query(request)).statusCode).toBe(403);
});

test("TC-004 H5 回报即完成，发送结果独立，缺失或不确定均为未知", async context => {
  const { post, handoff, query, completed } = fixture(context);
  const dispatch = event({stage: "running"});
  const key = code();
  expect((await post("dispatch", { dispatch, code: key })).statusCode).toBe(200);
  const { target } = await handoff.find(key);
  const receipt = await handoff.launch(key, "browser", target);
  await expect(handoff.confirm(key, "other", receipt)).rejects.toMatchObject({code: "FORBIDDEN"});
  expect(completed).toEqual([]);
  await handoff.confirm(key, "browser", receipt);
  await handoff.confirm(key, "browser", receipt);
  const {tenantId, terminalId, accountId, bindingVersion, executionId, taskId} = dispatch;
  expect(completed).toEqual([{tenantId, terminalId, accountId, bindingVersion, executionId, taskId}]);
  expect((await query({ endpoint: "mint.sidebar_draft.v1", code: key, executionId })).json().state).toBe("opened");
  const task = {publishedAction: { id: "1" }, todo: {status:"succeeded"}};
  for (const [status, actionStatus, sendStatus] of [
    ["running", undefined, "unknown"], ["outcome_unknown","unknown","unknown"],
    ["failed","failed","not_sent"], ["succeeded","succeeded","sent"]
  ]) expect(withSendStatus({...task, execution:{status, actionStatus}})).toMatchObject({...task, sendStatus});
  expect(withSendStatus({...task, execution:null})).toMatchObject({...task, sendStatus:"unknown"});
  expect(withSendStatus({...task,publishedAction:{id:"2"}})).not.toHaveProperty("sendStatus");
});
