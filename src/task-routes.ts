import { ExecutionEvent, CreateTaskSchema } from "./execution-management.js";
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
const TaskIdSchema = Type.Object(
  { taskId: IdSchema },
  { additionalProperties: false },
);

function requireJson(req: FastifyRequest) {
  if (
    req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  )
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
    templateId: IdSchema,
    templateVersion: Type.Integer({ minimum: 1 }),
    templateName: Type.String(),
    createdAt: Type.String(),
    targetCount: Type.Integer({ minimum: 1, maximum: 32 }),
    completedCount: Type.Integer({ minimum: 0, maximum: 32 }),
    status: Type.String({
      enum: ["queued", "running", "completed", "needs_attention"],
    }),
  });
  const detail = Type.Object({
    ...summary.properties,
    items: Type.Array(
      Type.Object({
        targetId: IdSchema,
        name: Type.String(),
        status: Type.String({ enum: ["queued", "completed", "failed"] }),
        sendStatus: Type.String({ enum: ["sent", "not_sent", "unknown"] }),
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
      return service().publish(
        await subject(req.headers.authorization),
        req.body,
      );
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
            accounts: Type.Array(
              Type.Object({ accountId: IdSchema, label: Type.String() }),
            ),
            nextCursor: Type.Optional(IdSchema),
          }),
        },
        querystring: Type.Object(
          { cursor: Type.Optional(IdSchema) },
          { additionalProperties: false },
        ),
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return service().options(
        await subject(req.headers.authorization),
        req.query.cursor,
      );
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
      return service().recipients(
        await subject(req.headers.authorization),
        req.body,
      );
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
        querystring: Type.Object(
          { cursor: Type.Optional(IdSchema) },
          { additionalProperties: false },
        ),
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
      const [task] = (
        await service().management.list(actor, undefined, req.params.taskId)
      ).items;
      if (!task) throw new MudError("NOT_FOUND");
      return task;
    },
  );
  if (tasks?.management && stem) {
    const m = tasks.management;
    const timer = setInterval(
      () => void m.recover().catch(() => app.log.warn("Mint 待办分发待重试")),
      15000,
    );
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
    const scope = Type.Object(
      {
        tenantId: IdSchema,
        ownerWorkspaceId: IdSchema,
        ownerUserId: IdSchema,
        accountId: IdSchema,
        terminalId: IdSchema,
        instanceId: IdSchema,
        bindingVersion: Type.Integer({ minimum: 1 }),
        targetId: Type.Optional(IdSchema),
        recipientRef: Type.Optional(
          Type.String({ minLength: 1, maxLength: 191 }),
        ),
        templateId: IdSchema,
        templateVersion: Type.Integer({ minimum: 1 }),
        manifestDigest: Type.String({ minLength: 32, maxLength: 128 }),
      },
      { additionalProperties: false },
    );
    for (const op of ["authorize", "bundle"]) {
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
            if (target?.recipientRef !== b.recipientRef)
              throw new MudError("FORBIDDEN");
          }
          const a = await m.assets.resolve(
            actor,
            b.templateId,
            b.templateVersion,
          );
          if (a.manifestDigest !== b.manifestDigest)
            throw new MudError("FORBIDDEN");
          return op === "bundle"
            ? { bundle: a.bundle, tracePlan: a.tracePlan }
            : { authorized: true };
        },
      );
    }
  }
}
