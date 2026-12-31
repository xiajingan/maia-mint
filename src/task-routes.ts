import { ProgressReason } from "./execution-progress.js";
import { Redemption } from "./followup-contracts.js";
import { latestTemplate, ExecutionEvent, CreateTaskSchema } from "./execution-management.js";
import type { Tasks } from "./tasks.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type, type Static } from "typebox";
import {
  SearchWecomRecipientsSchema,
  WecomRecipientPageSchema,
  type SearchWecomRecipients,
} from "../contracts/recipients.js";
import { IdSchema } from "../contracts/index.js";
import { MudError } from "../domain/errors.js";
import { createTaskValidator } from "./task-validator.js";
import type { StemTerminals } from "../infrastructure/stem-terminals.js";
import type { BrowserSubject } from "../http/routes.js";
const ajv = createTaskValidator();
const TaskIdSchema = Type.Object({ taskId: IdSchema }, { additionalProperties: false });

function requireJson(req: FastifyRequest) {
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    throw new MudError("INVALID_INPUT");
}

export function registerTaskRoutes(
  app: FastifyInstance,
  subject: BrowserSubject,
  tasks: Tasks | undefined,
  stem: Pick<StemTerminals, "authorize"> | undefined,
) {
  const service = () => {
    if (!tasks || !stem) throw new MudError("UNAVAILABLE");
    return tasks;
  };
  const security = [{ bearerAuth: [] }];
  const summary = Type.Object({
    taskId: IdSchema,
    accountId: IdSchema,
    accountLabel: Type.Optional(Type.String()),
    terminalOffline: Type.Optional(Type.Boolean()),
    templateId: IdSchema,
    followupMode: Type.Optional(Type.Union([Type.Literal("manual"), Type.Literal("automatic")])),
    templateName: Type.String(),
    purpose: Type.Optional(Type.Literal("customer_followup")),
    expiresAt: Type.Optional(Type.Integer()),
    stoppedAt: Type.Optional(Type.Integer()),
    stopReason: Type.Optional(Type.Union([Type.Literal("cancelled"), Type.Literal("expired")])),
    pendingConfirmation: Type.Optional(Type.Boolean()),
    createdAt: Type.String(),
    targetCount: Type.Integer({ minimum: 1, maximum: 32 }),
    completedCount: Type.Integer({ minimum: 0, maximum: 32 }),
    failedCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 32 })),
    reviewCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 32 })),
    status: Type.String({
      enum: ["not_started", "running", "completed", "needs_attention", "partial_success", "failed", "cancelled"],
    }),
  });
  const detail = Type.Object({
    ...summary.properties,
    items: Type.Array(
      Type.Object({
        targetId: IdSchema,
        name: Type.String(),
        status: Type.String({
          enum: ["not_started", "running", "review", "completed", "failed", "cancelled", "expired"],
        }),
        reason: Type.Optional(ProgressReason),
        sendStatus: Type.Optional(Type.String({ enum: ["sent", "not_sent", "unknown"] })),
        followup: Type.Optional(
          Type.Object({
            notes: Type.String(),
            needsFollowUp: Type.Boolean(),
            submittedAt: Type.Integer(),
          }),
        ),
      }),
      { maxItems: 32 },
    ),
  });
  const base = "/api/mint/v1/execution-tasks";
  app.post<{ Body: Static<typeof CreateTaskSchema> }>(
    base,
    {
      schema: {
        operationId: "createExecutionTask",
        security,
        body: CreateTaskSchema,
        response: { 200: Type.Object({ taskId: IdSchema, todoId: IdSchema }) },
      },
      validatorCompiler: () => ajv.compile(CreateTaskSchema),
    },
    async (req) => {
      requireJson(req);
      return service().publish(await subject(req.headers.authorization), req.body);
    },
  );
  app.get<{ Querystring: { cursor?: string } }>(
    base + "/options",
    {
      schema: {
        operationId: "getExecutionTaskOptions",
        security,
        response: {
          200: Type.Object({
            accounts: Type.Array(Type.Object({ accountId: IdSchema, label: Type.String(), hasTerminal: Type.Optional(Type.Boolean()) })),
            nextCursor: Type.Optional(IdSchema),
          }),
        },
        querystring: Type.Object({ cursor: Type.Optional(IdSchema) }, { additionalProperties: false }),
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return service().options(await subject(req.headers.authorization), req.query.cursor);
    },
  );
  app.post<{ Body: SearchWecomRecipients }>(
    base + "/recipients",
    {
      schema: {
        operationId: "searchWecomRecipients",
        security,
        body: SearchWecomRecipientsSchema,
        response: { 200: WecomRecipientPageSchema },
      },
      validatorCompiler: () => ajv.compile(SearchWecomRecipientsSchema),
    },
    async (req, reply) => {
      requireJson(req);
      void reply.header("Cache-Control", "private, no-store");
      return service().recipients(await subject(req.headers.authorization), req.body);
    },
  );
  app.get<{ Querystring: { cursor?: string } }>(
    base,
    {
      schema: {
        operationId: "listExecutionTasks",
        security,
        response: {
          200: Type.Object({
            items: Type.Array(summary),
            nextCursor: Type.Optional(IdSchema),
          }),
        },
        querystring: Type.Object({ cursor: Type.Optional(IdSchema) }, { additionalProperties: false }),
      },
    },
    async (req, reply) => {
      const actor = await subject(req.headers.authorization);
      await service().access(actor);
      void reply.header("Cache-Control", "private, no-store");
      return service().management.list(actor, req.query.cursor);
    },
  );
  app.get<{ Params: { taskId: string } }>(
    base + "/:taskId",
    {
      schema: {
        operationId: "getExecutionTask",
        security,
        params: TaskIdSchema,
        response: { 200: detail },
      },
    },
    async (req, reply) => {
      const actor = await subject(req.headers.authorization);
      await service().access(actor);
      void reply.header("Cache-Control", "private, no-store");
      const [task] = (await service().management.list(actor, undefined, req.params.taskId)).items;
      if (!task) throw new MudError("NOT_FOUND");
      return task;
    },
  );
  const impact = Type.Object(
    {
      draftCount: Type.Integer({ minimum: 0, maximum: 32 }),
      revision: Type.Integer({ minimum: 0, maximum: 2147483647 }),
    },
    { additionalProperties: false },
  );
  app.get<{ Params: Static<typeof TaskIdSchema> }>(
    base + "/:taskId/cancellation",
    {
      schema: {
        operationId: "previewExecutionTaskCancellation",
        security,
        params: TaskIdSchema,
        response: { 200: impact },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return service().management.followups.preview(
        await subject(req.headers.authorization),
        req.params.taskId,
      );
    },
  );
  app.post<{
    Params: Static<typeof TaskIdSchema>;
    Body: Static<typeof impact>;
  }>(
    base + "/:taskId/cancel",
    {
      validatorCompiler: ({ schema }) => ajv.compile(schema),
      schema: {
        operationId: "cancelExecutionTask",
        security,
        params: TaskIdSchema,
        body: impact,
        response: {
          200: Type.Object({
            status: Type.String({
              enum: ["cancelled", "expired", "completed"],
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      requireJson(req);
      void reply.header("Cache-Control", "private, no-store");
      return service().management.followups.cancel(
        await subject(req.headers.authorization),
        req.params.taskId,
        req.body,
      );
    },
  );
  if (tasks?.management && stem) {
    const m = tasks.management;
    const timer = setInterval(() => void m.recover().catch(() => app.log.warn("Mint 待办分发待重试")), 15000);
    timer.unref();
    app.addHook("onClose", async () => {
      clearInterval(timer);
    });
    const authorize = async (req: FastifyRequest) => {
      await stem.authorize(req.headers.authorization, "task:authority");
      requireJson(req);
    };
    app.post<{ Body: Static<typeof ExecutionEvent> }>(
      "/internal/mint/v1/execution-events",
      {
        config: { terminalRoute: true },
        onRequest: authorize,
        validatorCompiler: () => ajv.compile(ExecutionEvent),
        schema: { hide: true, body: ExecutionEvent },
      },
      (req) => m.receive(req.body),
    );
    app.post<{ Body: Static<typeof Redemption> }>(
      "/internal/mint/v1/followups/reconcile",
      {
        config: { terminalRoute: true },
        onRequest: authorize,
        validatorCompiler: () => ajv.compile(Redemption),
        schema: { hide: true, body: Redemption },
      },
      (req) => m.followups.reconcile(req.body),
    );
    const scope = Type.Object(
      {
        purpose: Type.Optional(Type.Literal("customer_followup")),
        followupMode: Type.Optional(Type.Union([Type.Literal("manual"), Type.Literal("automatic")])),
        manualChat: Type.Optional(Type.Literal(true)),
        tenantId: IdSchema,
        ownerWorkspaceId: IdSchema,
        ownerUserId: IdSchema,
        accountId: IdSchema,
        terminalId: Type.Union([IdSchema, Type.Null()]),
        instanceId: IdSchema,
        bindingVersion: Type.Integer({ minimum: 1 }),
        targetId: Type.Optional(IdSchema),
        recipientRef: Type.Optional(Type.String({ minLength: 1, maxLength: 191 })),
        templateId: IdSchema,
        templateVersion: Type.Integer({ minimum: 1 }),
        manifestDigest: Type.String({ minLength: 32, maxLength: 128 }),
      },
      { additionalProperties: false },
    );
    for (const op of ["authorize", "bundle", "latest"]) {
      app.post<{ Body: Static<typeof scope> }>(
        "/internal/mud/v1/executions/" + op,
        {
          config: { terminalRoute: true },
          onRequest: authorize,
          validatorCompiler: () => ajv.compile(scope),
          schema: { hide: true, body: scope },
        },
        async (req) => {
          const b = req.body;
          const actor = { userId: b.ownerUserId, tenantId: b.tenantId };
          await tasks.access(actor);
          const s = await tasks.sendAccount(actor, b.accountId);
          if (
            s.terminalId !== b.terminalId ||
            s.bindingVersion !== b.bindingVersion ||
            s.instanceId !== b.instanceId ||
            b.ownerWorkspaceId !== b.tenantId
          )
            throw new MudError("FORBIDDEN");
          if (b.targetId || b.recipientRef) {
            if (!b.targetId || !b.recipientRef) throw new MudError("FORBIDDEN");
            const [target] = await m.recipients(s, [b.targetId]);
            if (target?.recipientRef !== b.recipientRef) throw new MudError("FORBIDDEN");
          }
          if (Boolean(b.purpose) !== Boolean(b.followupMode) || (b.manualChat && b.purpose))
            throw new MudError("FORBIDDEN");
          if (op === "latest") {
            const executor = b.manualChat || b.followupMode === "manual" ? "manual" : "select";
            return { template: await latestTemplate(m.assets, actor, b.templateId, !!b.purpose, executor) };
          }
          if (b.manualChat || b.followupMode === "manual") {
            if (op !== "authorize") throw new MudError("FORBIDDEN");
            const manual = await m.assets.resolveManualStarted(actor, {
              id: b.templateId,
              version: b.templateVersion,
            });
            if (!manual || manual.definition.purpose !== b.purpose || manual.manifestDigest !== b.manifestDigest)
              throw new MudError("FORBIDDEN");
            return { authorized: true };
          }
          const a = await m.assets.resolveStarted(actor, b.templateId, b.templateVersion, b.manifestDigest);
          if (a.definition.purpose !== b.purpose) throw new MudError("FORBIDDEN");
          if (a.manifestDigest !== b.manifestDigest) throw new MudError("FORBIDDEN");
          return op === "bundle" ? { bundle: a.bundle, tracePlan: a.tracePlan } : { authorized: true };
        },
      );
    }
  }
}
