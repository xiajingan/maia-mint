import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Static } from "typebox";
import type { WecomAccountService } from "../application/wecom-account.js";
import { ErrorViewSchema } from "../contracts/index.js";
import {
  WecomTaskExecutionInputSchema,
  WecomTaskExecutionViewSchema,
  WecomTaskStepInputSchema,
  WecomTaskStepViewSchema,
  WecomTaskStepConfirmInputSchema,
  WecomTaskStepConfirmViewSchema,
} from "../contracts/wecom-account.js";
import { pageHeader, pageContext, sessionCookie } from "../http/wecom-account.js";

export const accountPath = "/api/stem/v2/h5";
export function registerAccountTasks(
  app: FastifyInstance,
  account: () => WecomAccountService,
  options: { onRequest: (req: FastifyRequest) => Promise<void> },
) {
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
      if (req.body.includeInternal) {
        const result = await account().execution(
          req.body.context,
          sessionCookie(req, req.body.context),
          req.body.includeHostConfig,
          page,
          true,
          req.body.includeLaunch,
          req.body.sidebarRecipient,
        );
        if (result.currentTask?.stage === "preparing")
          pageContext(req, reply)?.(result.currentTask.executionId, "task", Date.now() + 30_000);
        return result;
      }
      return page === undefined
        ? account().execution(req.body.context, sessionCookie(req, req.body.context), req.body.includeHostConfig)
        : account().execution(
            req.body.context,
            sessionCookie(req, req.body.context),
            req.body.includeHostConfig,
            page,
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
        : account().launchStep(req.body, sessionCookie(req, req.body.context), page);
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
      return account().confirmStep(req.body, sessionCookie(req, req.body.context));
    },
  );
}
