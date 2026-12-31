import { test, expect, vi } from "vitest";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { createTasks } from "../src/mint/tasks.js";
import { registerTaskRoutes } from "../src/mint/task-routes.js";
import { safeError } from "../src/http/errors.js";

const actor = { tenantId: "10", userId: "11" },
  base = "/api/mint/v1/execution-tasks";
const input = {
  accountId: "12",
  templateId: "25",
  targetIds: ["201", "202"],
  text: "测试",
  requestId: randomUUID(),
};
function fixture() {
  const binding = {
    accountId: "12",
    contactId: "22",
    terminalId: "14",
    bindingVersion: 3,
    ownerUserId: "11",
  };
  const target = { ...binding, instanceId: "15" };
  const management = {
    publish: vi.fn(async () => ({ taskId: "200", todoId: "300" })),
    list: async () => ({ items: [] }),
    recover: async () => {},
  };
  const rows = Array.from({ length: 33 }, (_, i) => ({
    accountId: String(i + 12),
    terminal: { name: "账号" + i },
  }));
  const tx = {
    lockTerminal: async () => ({
      ownerUserId: actor.userId,
      accessState: "registered",
    }),
    accountForTerminal: async () => binding,
  };
  const activeMember = vi.fn(async () => true);
  const searchRecipients = vi.fn(async () => ({
    items: [{ targetId: "201", label: "客户" }],
  }));
  const tasks = createTasks({
    management,
    activeMember,
    store: { transaction: (f) => f(tx) },
    channelAppId: "17",
    listAccounts: async () => rows,
    accountNameTargets: async () => [target],
    searchRecipients,
  });
  const app = Fastify();
  app.setErrorHandler((error, req, reply) => {
    if (error.validation) return reply.code(400).send({});
    const response = safeError(error, req.id);
    return reply.code(response.status).send(response.body);
  });
  registerTaskRoutes(app, async () => actor, tasks, {
    authorize: async () => {},
  });
  const post = (payload, path = "") =>
    app.inject({ method: "POST", url: base + path, payload });
  return { app, post, management, binding, activeMember, searchRecipients };
}
test("只接受模板任务，旧任务路径和类型不可用", async () => {
  const { app, post, management } = fixture();
  try {
    for (const type of [
      "execution_template",
      "action_flow",
      "fixed_test_send",
      "desktop",
    ])
      expect((await post({ ...input, type })).statusCode).toBe(400);
    for (const change of [
      { templateId: undefined },
      { templateVersion: 0 },
      { targetIds: ["1", "1"] },
      { targetIds: [] },
      { requestId: "bad" },
      { actionId: "26" },
    ])
      expect((await post({ ...input, ...change })).statusCode).toBe(400);
    expect(management.publish).not.toHaveBeenCalled();
    expect((await post(input)).statusCode).toBe(200);
    expect(management.publish).toHaveBeenCalledWith(
      actor,
      input,
      expect.objectContaining({
        terminalId: "14",
        accountId: "12",
        bindingVersion: 3,
      }),
    );
    for (const path of [
      "fixed-tasks",
      "terminals/14/task-queue",
      "entity-state",
    ])
      expect((await app.inject("/api/mint/v1/" + path)).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});
test("选项只返回账号与游标，客户查询按当前绑定核对", async () => {
  const { app, post, binding, searchRecipients } = fixture();
  try {
    const options = (await app.inject(base + "/options")).json();
    expect(Object.keys(options).sort()).toEqual(["accounts", "nextCursor"]);
    expect(options.accounts).toHaveLength(32);
    expect(options.accounts[0]).toMatchObject({ accountId: "12", hasTerminal: true });
    expect(options.nextCursor).toBe("43");
    const query = { accountId: "12", kind: "external", q: "客户" };
    expect((await post(query, "/recipients")).json().items[0].targetId).toBe(
      "201",
    );
    binding.terminalId = "15";
    expect((await post(input)).statusCode).toBe(404);
    binding.terminalId = "14";
    binding.bindingVersion++;
    expect((await post(query, "/recipients")).statusCode).toBe(404);
    expect(searchRecipients).toHaveBeenCalledTimes(1);
    expect((await post(input)).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});
test("任务入口以当前成员权限为准，查询途中撤销立即停止", async () => {
  const { app, post, activeMember, management } = fixture();
  try {
    activeMember.mockResolvedValueOnce(true).mockResolvedValue(false);
    expect(
      (await post({ accountId: "12", kind: "external", q: "" }, "/recipients"))
        .statusCode,
    ).toBe(404);
    expect((await app.inject(base + "/options")).statusCode).toBe(404);
    expect((await app.inject(base)).statusCode).toBe(404);
    expect((await post(input)).statusCode).toBe(404);
    expect(management.publish).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
