import { test, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { registerTaskRoutes } from "../src/mint/task-routes.js";
import { MudError } from "../src/domain/errors.js";
import { safeError } from "../src/http/errors.js";

test("创建和取消只接收业务输入，预览与详情不泄露草稿或来源凭据", async () => {
  const app = Fastify();
  const actor = { tenantId: "10", userId: "11" };
  const base = "/api/mint/v1/execution-tasks";
  const impact = { draftCount: 1, revision: 4 };
  const summary = {
    taskId: "70",
    accountId: "20",
    templateId: "30",
    templateName: "跟进",
    purpose: "customer_followup",
    createdAt: new Date().toISOString(),
    targetCount: 3,
    completedCount: 0,
    failedCount: 1,
    reviewCount: 1,
    status: "needs_attention",
  };
  const publish = vi.fn(async () => ({ taskId: "70", todoId: "71" }));
  const cancel = vi.fn(async () => ({ status: "cancelled" }));
  const reconcile = vi.fn();
  const management = {
    recover: async () => {},
    list: async () => ({
      items: [
        {
          ...summary,
          items: [
            { targetId: "31", name: "客户", status: "running", draft: "秘密", token: "凭据" },
            { targetId: "32", name: "客户B", status: "failed", reason: "before_submit" },
            { targetId: "33", name: "客户C", status: "review", reason: "unconfirmed" },
          ],
        },
      ],
    }),
    followups: { preview: async () => ({ ...impact, notes: "秘密" }), cancel, reconcile },
  };
  app.setErrorHandler((error, req, reply) => {
    if (error.validation) return reply.code(400).send({});
    const response = safeError(error, req.id);
    return reply.code(response.status).send(response.body);
  });
  registerTaskRoutes(
    app,
    async () => actor,
    { management, publish, access: async () => {} },
    {
      authorize: async () => {
        throw new MudError("UNAUTHENTICATED");
      },
    },
  );
  const post = (path, payload) => app.inject({ method: "POST", url: base + path, payload });
  try {
    const input = {
      accountId: "20",
      templateId: "30",
      targetIds: ["31"],
      requestId: randomUUID(),
      expiresAt: Date.now() + 60000,
    };
    for (const extra of [
      { templateVersion:1 },
      { expiresAt: "123" },
      { expiresAt: 0 },
      { mode: "manual" },
      { operationId: "mint.followup.submit" },
      { targetLineId: "72" },
      { notes: "秘密" },
    ])
      expect((await post("", { ...input, ...extra })).statusCode).toBe(400);
    expect(publish).not.toHaveBeenCalled();
    expect((await post("", input)).statusCode).toBe(200);
    expect(publish).toHaveBeenCalledWith(actor, input);
    const preview = await app.inject(base + "/70/cancellation");
    expect(preview.json()).toEqual(impact);
    expect(preview.headers["cache-control"]).toContain("no-store");
    const detail = await app.inject(base + "/70");
    expect(detail.json()).toEqual({
      ...summary,
      items: [
        { targetId: "31", name: "客户", status: "running" },
        { targetId: "32", name: "客户B", status: "failed", reason: "before_submit" },
        { targetId: "33", name: "客户C", status: "review", reason: "unconfirmed" },
      ],
    });
    expect(detail.headers["cache-control"]).toContain("no-store");
    for (const value of [
      { draftCount: 1 },
      { revision: 4 },
      { ...impact, ownerId: "11" },
      { ...impact, draftCount: -1 },
    ]) {
      expect((await post("/70/cancel", value)).statusCode).toBe(400);
    }
    expect(cancel).not.toHaveBeenCalled();
    expect((await post("/70/cancel", impact)).json()).toEqual({ status: "cancelled" });
    expect(cancel).toHaveBeenCalledWith(actor, "70", impact);
    const denied = await app.inject({
      method: "POST",
      url: "/internal/mint/v1/followups/reconcile",
      payload: {},
    });
    expect(denied.statusCode).toBe(401);
    expect(reconcile).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
