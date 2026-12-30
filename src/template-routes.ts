import type { FastifyInstance } from "fastify";
import type { BrowserActorResolver } from "../http/routes.js";
import type { AutomationAssets } from "../application/automation-assets.js";
import { AutomationQuerySchema } from "../contracts/automation-assets.js";
import { WorkErrorSchema } from "../contracts/action-definitions.js";
import { MudError } from "../domain/errors.js";
import { operations as formOperations, CatalogSchema } from "./template-operations.js";

export function registerTemplateOperations(
  server: FastifyInstance,
  actor: BrowserActorResolver,
  assets: Pick<AutomationAssets, "assertUse">,
) {
  const security = [{ bearerAuth: [] }];
  const errors = { "4xx": WorkErrorSchema, "5xx": WorkErrorSchema };
  server.get<{ Querystring: { workspaceId: string } }>(
    "/api/mint/v1/execution-templates/authoring-catalog",
    {
      schema: {
        operationId: "listTemplateOperations",
        security,
        querystring: AutomationQuerySchema,
        response: { 200: CatalogSchema, ...errors },
      },
    },
    async (req) => {
      const user = await actor(req.headers.authorization);
      if (user.tenantId !== req.query.workspaceId) throw new MudError("NOT_FOUND");
      await assets.assertUse(user);
      return {
        operations: formOperations.map(({ version, ...operation }) => {
          void version;
          return operation;
        }),
      };
    },
  );
}
