import { Type, type Static } from "typebox";
import { IdSchema as id } from "../contracts/ids.js";
import {
  FormBindingSchema,
  ExecutionComponentSchema,
  ExecutionTemplateDefinitionSchema,
} from "./template-definition.js";
const strict = { additionalProperties: false };
const version = Type.Integer({ minimum: 1 }),
  revision = Type.Integer({ minimum: 0 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const uuid = Type.String({ pattern: "^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$" });
const template = { templateId: id, templateVersion: version, manifestDigest: hash };
const form = {
  ...template,
  name: ExecutionTemplateDefinitionSchema.properties.name,
  phaseRules: ExecutionTemplateDefinitionSchema.properties.phaseRules,
  focusPages: ExecutionTemplateDefinitionSchema.properties.focusPages,
  targetOnly: ExecutionTemplateDefinitionSchema.properties.targetOnly,
  requireFilled: ExecutionTemplateDefinitionSchema.properties.requireFilled,
  workbenchOrder: ExecutionTemplateDefinitionSchema.properties.workbenchOrder,
  sidebarOrder: ExecutionTemplateDefinitionSchema.properties.sidebarOrder,
  components: ExecutionTemplateDefinitionSchema.properties.components,
  purpose: Type.Literal("customer_followup"),
  bindings: Type.Array(FormBindingSchema, { minItems: 1, maxItems: 12 }),
  completion: Type.Object({
    button: ExecutionComponentSchema.properties.id,
    receipt: Type.Literal("followup.submitted"),
  }, strict),
};
export const FollowupTemplate = Type.Union([
  Type.Object({ ...form, mode: Type.Literal("manual") }, strict),
  Type.Object({ ...form, mode: Type.Literal("automatic"), actionId: id, actionVersion: version }, strict),
]);
const page = {
  tenantId: id,
  instanceId: id,
  accountId: id,
  bindingVersion: version,
  pageId: hash,
  host: Type.Union([Type.Literal("workbench"), Type.Literal("sidebar")]),
  recipientRef: Type.Optional(Type.String({ minLength: 1, maxLength: 191 })),
};
export const Page = Type.Object({ ...page, ownerUserId: id });
export type PageScope = Static<typeof Page>;
export const Grant = Type.Object(
  {
    invocationId: uuid,
    template: FollowupTemplate,
    token: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_-]{43}$" })),
    state: Type.Union([Type.Literal("issued"), Type.Literal("redeemed"), Type.Literal("settled")]),
  },
  strict,
);
export const Redemption = Type.Object(
  {
    ...page,
    ...template,
    ownerUserId: id,
    ownerWorkspaceId: id,
    executionId: id,
    attemptId: id,
    executor: Type.Union([Type.Literal("manual"), Type.Literal("celt")]),
    taskId: id,
    todoId: id,
    targetLineId: id,
    viewRevision: revision,
    recordRevision: revision,
    buttonId: ExecutionComponentSchema.properties.id,
    requestId: uuid,
    invocationId: uuid,
    requestDigest: hash,
    focusValues: Type.Optional(Type.Record(Type.String({
      pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,47}\\.(value|checked)$",
    }), Type.Union([
      Type.String({ maxLength: 2000 }), Type.Boolean(),
    ]), { ...strict, maxProperties: 12 })),
    operation: FormBindingSchema.properties.operation,
  },
  strict,
);
export type Authorization = Static<typeof Redemption>;
export const Fields = Type.Object(
  {
    notes: Type.String({ maxLength: 2000 }), needsFollowUp: Type.Boolean(),
    advance: Type.Optional(Type.Object({
      notes: Type.Optional(Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,47}\\.value$" })),
      needsFollowUp: Type.Optional(Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,47}\\.checked$" })),
    }, strict)),
  },
  strict,
);
export const Accepted = Type.Object({ accepted: Type.Literal(true) }, strict);
export interface FormInput {
  executionId: string;
  viewRevision: number;
  recordRevision: number;
  buttonId: string;
  requestId: string;
  values: Record<string, unknown>;
}
