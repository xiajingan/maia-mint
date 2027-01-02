import { createTaskValidator } from "./task-validator.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Static } from "typebox";
import type { WecomAccountService } from "../application/wecom-account.js";
import { ErrorViewSchema } from "../contracts/index.js";
import {
  ComponentInteractionSchema,
  ComponentInteractionResultSchema,
  InvokeTemplateOperationSchema,
  InvocationResultSchema,
  WecomTaskExecutionInputSchema,
  WecomTaskExecutionViewSchema,
  WecomTaskStepInputSchema,
  WecomTaskStepViewSchema,
  WecomTaskStepConfirmInputSchema,
  WecomTaskStepConfirmViewSchema,
} from "../contracts/wecom-account.js";
import {
  pageHeader,
  pageContext,
  sessionCookie,
} from "../http/wecom-account.js";

// Opt-in, time-limited diagnostics for isolated TEST. Never log request objects,
// session data, H5 field values, account identifiers or arbitrary header values.
function observePoll(
  req: FastifyRequest,
  reply: import("fastify").FastifyReply,
  page: string | undefined,
) {
  const until = Number(process.env.MAIA_TEST_H5_OBSERVE_UNTIL);
  if (
    process.env.MAIA_TEST_TERMINALS !== "1" ||
    !Number.isSafeInteger(until) ||
    until <= Date.now()
  )
    return;
  const host =
    page === "/account"
      ? "workbench"
      : page === "/account/exec/"
        ? "sidebar"
        : undefined;
  if (!host) return;
  const sample = req.headers["x-maia-h5-rendered"];
  const rendered =
    typeof sample === "string" &&
    /^(?:account|task|other|hidden|followup\.(?:editable|waiting)|(?:entry|form)\.(?:queued|login_completed|ready_for_member))$/.test(
      sample,
    )
      ? sample
      : "unknown";
  const started = Date.now();
  let round: string | undefined;
  let stage = "error";
  void reply.header("X-Maia-H5-Observe", "1");
  reply.raw.once("finish", () => {
    const status = reply.statusCode;
    console.info(
      JSON.stringify({
        event: "h5.poll",
        at: started,
        host,
        rendered,
        status,
        round,
        stage: status === 200 ? stage : "error",
      }),
    );
  });
  return (view: Awaited<ReturnType<WecomAccountService["execution"]>>) => {
    const binding = view.currentBinding;
    round = binding?.operationId;
    stage = binding
      ? binding.stage + "." + binding.authorization
      : "currentForm" in view && view.currentForm
        ? "followup." + view.currentForm.mode + (view.currentForm.enabled ? ".ready" : ".waiting")
        : view.currentTask
          ? "task"
          : "idle";
  };
}

export const accountPath = "/api/stem/v2/h5";
export function registerAccountTasks(
  app: FastifyInstance,
  account: () => WecomAccountService,
  options: { onRequest: (req: FastifyRequest) => Promise<void> },
) {
  const formValidator = createTaskValidator();
  const errors = { "4xx": ErrorViewSchema, "5xx": ErrorViewSchema };
  app.post<{ Body: Static<typeof WecomTaskExecutionInputSchema> }>(
    `${accountPath}/execution`,
    {
      ...options,
      schema: {
        operationId: "getWecomTaskExecution",
        body: WecomTaskExecutionInputSchema,
        response: { 200: WecomTaskExecutionViewSchema, ...errors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      const page = pageHeader(req);
      const observe = observePoll(req, reply, page);
      const result = await account().execution(
        req.body.context,
        sessionCookie(req, req.body.context),
        page,
        req.body.includeLaunch,
        req.body.sidebarRecipient,
      );
      observe?.(result);
      if (result.currentBinding) {
        const { operationId, authorization, validUntil } =
          result.currentBinding;
        pageContext(req, reply)?.(operationId, authorization, validUntil);
      } else if (result.currentTask?.stage === "preparing")
        pageContext(req, reply)?.(
          result.currentTask.executionId,
          "task",
          Date.now() + 30_000,
        );
      return result;
    },
  );
  app.post<{ Body: Static<typeof ComponentInteractionSchema> }>(
    accountPath + "/execution/interaction",
    {
      ...options,
      bodyLimit: 98304,
      validatorCompiler: ({ schema }) => formValidator.compile(schema),
      schema: {
        operationId: "confirmComponentInteraction",
        body: ComponentInteractionSchema,
        response: { 200: ComponentInteractionResultSchema, ...errors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return account().confirmInteraction(
        req.body,
        sessionCookie(req, req.body.context),
        pageHeader(req),
        req.headers["x-maia-csrf"],
      );
    },
  );
  app.post<{ Body: Static<typeof InvokeTemplateOperationSchema> }>(
    accountPath + "/execution/invoke",
    {
      ...options,
      bodyLimit: 32768,
      validatorCompiler: ({ schema }) => formValidator.compile(schema),
      schema: {
        operationId: "invokeTemplateOperation",
        body: InvokeTemplateOperationSchema,
        response: { 200: InvocationResultSchema, ...errors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return account().invokeForm(
        req.body,
        sessionCookie(req, req.body.context),
        pageHeader(req),
        req.headers["x-maia-csrf"],
      );
    },
  );
  app.post<{ Body: Static<typeof WecomTaskStepInputSchema> }>(
    `${accountPath}/execution/step`,
    {
      ...options,
      schema: {
        operationId: "launchWecomTaskStep",
        body: WecomTaskStepInputSchema,
        response: { 200: WecomTaskStepViewSchema, ...errors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      const page = pageHeader(req);
      return page === undefined
        ? account().launchStep(req.body, sessionCookie(req, req.body.context))
        : account().launchStep(
            req.body,
            sessionCookie(req, req.body.context),
            page,
          );
    },
  );
  app.post<{ Body: Static<typeof WecomTaskStepConfirmInputSchema> }>(
    `${accountPath}/execution/confirm`,
    {
      ...options,
      schema: {
        operationId: "confirmWecomTaskStep",
        body: WecomTaskStepConfirmInputSchema,
        response: { 200: WecomTaskStepConfirmViewSchema, ...errors },
      },
    },
    async (req, reply) => {
      void reply.header("Cache-Control", "private, no-store");
      return account().confirmStep(
        req.body,
        sessionCookie(req, req.body.context),
      );
    },
  );
}
