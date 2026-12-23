import { EventSchema, type MintEvent } from "./active-store.js";
import type { ActiveTodos } from "./active.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type } from "typebox";
import type { FixedTaskAuthority } from "../application/fixed-task-authority.js";
import type { FixedTasks } from "../application/fixed-tasks.js";
import type { FixedChatHandoff } from "../application/fixed-chat-handoff.js";
import {
  ChatHandoffCommandSchema,
  ChatHandoffViewSchema,
  type ChatHandoffCommand,
} from "../contracts/fixed-chat-handoff.js";
import {
  AffectedFixedTasksSchema,
  SubmitFixedTaskSchema,
  FixedTaskOptionsSchema,
  FixedTaskOptionsQuerySchema,
  FixedTaskViewQuerySchema,
  PublishFixedTaskSchema,
  SearchWecomRecipientsSchema,
  WecomRecipientPageSchema,
  type SearchWecomRecipients,
  ListFixedTasksSchema,
  fixedTaskProtocol as protocol,
  type AffectedFixedTasks,
  type FixedTaskAuthorityInput,
  type FixedTaskOptionsQuery,
  type FixedTaskViewQuery,
  type ListFixedTasks,
  type SubmitFixedTask,
  type PublishFixedTask,
} from "../contracts/fixed-task-authority.js";
import { ErrorViewSchema, IdSchema } from "../contracts/index.js";
import { MudError } from "../domain/errors.js";
import { createFixedTaskValidator } from "../infrastructure/stem-fixed-tasks.js";
import type { StemTerminals } from "../infrastructure/stem-terminals.js";
import type { BrowserSubject } from "../http/routes.js";

const prefix = "/api/mint/v1/fixed-tasks";
const security = [{ bearerAuth: [] }];
const errors = {
  400: ErrorViewSchema,
  401: ErrorViewSchema,
  403: ErrorViewSchema,
  404: ErrorViewSchema,
  409: ErrorViewSchema,
  429: ErrorViewSchema,
  503: ErrorViewSchema,
};
const trialErrors = { "4xx": ErrorViewSchema, "5xx": ErrorViewSchema };
const ajv = createFixedTaskValidator();
const authorityBody = ajv.compile(protocol.FixedTaskAuthority);
const submitBody = ajv.compile(SubmitFixedTaskSchema);
const affectedBody = ajv.compile(AffectedFixedTasksSchema);
const searchBody = ajv.compile(SearchWecomRecipientsSchema);
const publishBody = ajv.compile(PublishFixedTaskSchema);
const listQuery = ajv.compile(ListFixedTasksSchema);
const optionsQuery = ajv.compile(FixedTaskOptionsQuerySchema);
const viewQuery = ajv.compile(FixedTaskViewQuerySchema);
const TaskIdSchema = Type.Object({ taskId: IdSchema }, { additionalProperties: false });

function requireJson(req: FastifyRequest) {
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    throw new MudError("INVALID_INPUT");
}

export function registerFixedTaskRoutes(
  app: FastifyInstance,
  subject: BrowserSubject,
  tasks: FixedTasks | undefined,
  authority: FixedTaskAuthority | undefined,
  stem: Pick<StemTerminals, "authorize"> | undefined,
  handoff?: FixedChatHandoff,
  active?: ActiveTodos,
) {
  function service() {
    if (!tasks) throw new MudError("UNAVAILABLE");
    return tasks;
  }
  const retry = Type.Object({ taskId: IdSchema, executionId: IdSchema }, { additionalProperties: false });
  app.post<{ Body: { taskId: string; executionId: string } }>(
    prefix + "/retry",
    {
      onRequest: async (req) => requireJson(req),
      validatorCompiler: () => ajv.compile(retry),
      schema: {
        operationId: "retryFixedTask",
        security,
        body: retry,
        response: { 200: protocol.FixedTaskCreated, ...errors },
      },
    },
    async (req) => service().retry(await subject(req.headers.authorization), req.body),
  );
  app.post<{ Body: SubmitFixedTask }>(
    prefix,
    {
      onRequest: async (req) => requireJson(req),
      validatorCompiler: () => submitBody,
      schema: {
        operationId: "submitFixedTask",
        security,
        body: SubmitFixedTaskSchema,
        response: { 200: protocol.FixedTaskCreated, ...errors },
      },
    },
    async (req) => {
      const actor = await subject(req.headers.authorization);
      return service().submit(actor, req.body);
    },
  );

  app.get<{ Querystring: FixedTaskOptionsQuery }>(
    `${prefix}/options`,
    {
      validatorCompiler: () => optionsQuery,
      schema: {
        operationId: "getFixedTaskOptions",
        security,
        querystring: FixedTaskOptionsQuerySchema,
        response: { 200: FixedTaskOptionsSchema, ...trialErrors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return service().options(
        await subject(req.headers.authorization),
        req.query.fixedDefinitions === "true",
        req.query.actionCursor,
        req.query.actionFlows === "true",
        req.query.flowCursor,
        req.query.flowAccountCursor,
      );
    },
  );
  app.get<{ Params: { terminalId: string } }>(
    "/api/mint/v1/terminals/:terminalId/task-queue",
    {
      schema: {
        operationId: "getTerminalTaskQueue",
        security,
        params: Type.Object({ terminalId: IdSchema }, { additionalProperties: false }),
        response: { 200: protocol.FixedTaskQueueResponse, ...errors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return service().queue(await subject(req.headers.authorization), req.params.terminalId);
    },
  );
  app.post<{ Body: SearchWecomRecipients }>(
    `${prefix}/recipients`,
    {
      onRequest: async (req) => requireJson(req),
      validatorCompiler: () => searchBody,
      schema: {
        operationId: "searchWecomRecipients",
        security,
        body: SearchWecomRecipientsSchema,
        response: { 200: WecomRecipientPageSchema, ...errors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return service().recipients(await subject(req.headers.authorization), req.body);
    },
  );
  app.post<{ Body: PublishFixedTask }>(
    `${prefix}/publish`,
    {
      onRequest: async (req) => requireJson(req),
      validatorCompiler: () => publishBody,
      schema: {
        operationId: "publishFixedTask",
        security,
        body: PublishFixedTaskSchema,
        response: { 200: protocol.FixedTaskCreated, ...trialErrors },
      },
    },
    async (req) => {
      return service().publish(await subject(req.headers.authorization), req.body);
    },
  );
  app.get<{ Querystring: ListFixedTasks }>(
    prefix,
    {
      validatorCompiler: () => listQuery,
      schema: {
        operationId: "listFixedTasks",
        security,
        querystring: ListFixedTasksSchema,
        response: { 200: protocol.FixedTaskListResponse, ...trialErrors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return service().list(await subject(req.headers.authorization), req.query);
    },
  );

  app.post<{ Body: AffectedFixedTasks }>(
    `${prefix}/affected`,
    {
      onRequest: async (req) => requireJson(req),
      validatorCompiler: () => affectedBody,
      schema: {
        operationId: "listAffectedFixedTasks",
        security,
        body: AffectedFixedTasksSchema,
        response: { 200: protocol.AffectedTaskResponse, ...errors },
      },
    },
    async (req) => {
      const actor = await subject(req.headers.authorization);
      return service().affected(actor, req.body);
    },
  );

  app.get<{ Params: { taskId: string }; Querystring: FixedTaskViewQuery }>(
    `${prefix}/:taskId`,
    {
      validatorCompiler: ({ httpPart }) => (httpPart === "querystring" ? viewQuery : ajv.compile(TaskIdSchema)),
      schema: {
        operationId: "getFixedTask",
        security,
        params: TaskIdSchema,
        querystring: FixedTaskViewQuerySchema,
        response: { 200: protocol.FixedTaskDetailResponse, ...errors },
      },
    },
    async (req) => {
      const actor = await subject(req.headers.authorization);
      return service().detail(
        actor,
        req.params.taskId,
        req.query.includePublishedAction === "true" ? true : undefined,
      );
    },
  );

  app.post<{ Body: FixedTaskAuthorityInput }>(
    "/internal/mud/v1/fixed-task-authority",
    {
      config: { terminalRoute: true },
      onRequest: async (req) => {
        if (!stem) throw new MudError("UNAVAILABLE");
        await stem.authorize(req.headers.authorization, "task:authority");
        requireJson(req);
      },
      validatorCompiler: () => authorityBody,
      schema: {
        hide: true,
        body: protocol.FixedTaskAuthority,
        response: {
          200: protocol.FixedTaskAuthorityResponse,
          "4xx": protocol.ErrorResponse,
          "5xx": protocol.ErrorResponse,
        },
      },
    },
    async (req) => {
      if (!authority) throw new MudError("UNAVAILABLE");
      return authority(req.body);
    },
  );

  app.post<{ Body: MintEvent }>(
    "/internal/mint/v1/dispatch",
    {
      config: { terminalRoute: true },
      onRequest: async (req) => {
        if (!stem || !active || !handoff) throw new MudError("UNAVAILABLE");
        await stem.authorize(req.headers.authorization, "task:authority");
        requireJson(req);
      },
      validatorCompiler: () => ajv.compile(EventSchema),
      schema: {
        hide: true,
        body: EventSchema,
        response: { 200: ChatHandoffViewSchema, "4xx": protocol.ErrorResponse, "5xx": protocol.ErrorResponse },
      },
    },
    async (req) => {
      if (!active || !handoff) throw new MudError("UNAVAILABLE");
      const { code, dispatch } = req.body;
      const {
        stage,
        version,
        executionId,
        tenantId,
        accountId,
        instanceId,
        terminalId,
        bindingVersion,
        targetId,
        recipientRef,
        expiresAt,
      } = dispatch;
      if (stage !== "closed") {
        if (stage === "running" && version !== 2) throw new MudError("FORBIDDEN");
        await handoff.device(
          {
            phase: "prepare",
            code,
            target: {
              executionId,
              tenantId,
              accountId,
              instanceId,
              terminalId,
              bindingVersion,
              targetId,
              recipientRef,
              expiresAt,
              ...(stage === "running" && { step: "sidebar_draft" as const }),
            },
          },
          "dispatch",
        );
      }
      if (!(await active.sync(dispatch))) throw new MudError("CONFLICT");
      return { state: "waiting" as const };
    },
  );

  app.post<{ Body: ChatHandoffCommand }>(
    "/internal/mint/v1/active-todos",
    {
      config: { terminalRoute: true },
      onRequest: async (req) => {
        if (!stem || !handoff) throw new MudError("UNAVAILABLE");
        await stem.authorize(req.headers.authorization, "task:authority");
        requireJson(req);
      },
      validatorCompiler: () => ajv.compile(ChatHandoffCommandSchema),
      schema: {
        hide: true,
        body: ChatHandoffCommandSchema,
        response: { 200: ChatHandoffViewSchema, "4xx": protocol.ErrorResponse, "5xx": protocol.ErrorResponse },
      },
    },
    async (req) => {
      if (!handoff) throw new MudError("UNAVAILABLE");
      return handoff.device(req.body);
    },
  );
}
