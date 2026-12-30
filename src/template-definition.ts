import { Type, type Static } from "typebox";
import { IdSchema as id } from "../contracts/ids.js";
import { AssetVersionSchema as version } from "../contracts/action-delivery.js";
const name = Type.String({ minLength: 1, maxLength: 128 });
const strict = { additionalProperties: false };
export const ExecutionComponentSchema = Type.Object(
  {
    id: Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,47}$" }),
    type: Type.Union([
      Type.Literal("contact"),
      Type.Literal("text"),
      Type.Literal("input"),
      Type.Literal("checkbox"),
      Type.Literal("button"),
    ]),
    version: Type.Literal(1),
    label: name,
    content: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    required: Type.Optional(Type.Boolean()),
    placeholder: Type.Optional(name),
    action: Type.Optional(
      Type.Union([
        Type.Literal("validate"),
        Type.Literal("reset"),
        Type.Literal("bind"),
        Type.Literal("invoke"),
      ]),
    ),
    reloginLabel: Type.Optional(name),
  },
  strict,
);
const buttonId = ExecutionComponentSchema.properties.id;
const source = Type.String({ maxLength: 56 });
export const FormBindingSchema = Type.Object(
  {
    button: buttonId,
    operation: Type.Object(
      {
        id: Type.Union([
          Type.Literal("mint.followup.save"),
          Type.Literal("mint.followup.submit"),
        ]),
        version: Type.Literal(1),
      },
      strict,
    ),
    inputs: Type.Object({ notes: source, needsFollowUp: Type.Optional(source) }, strict),
  },
  strict,
);
export const ExecutionTemplateDefinitionSchema = Type.Object(
  {
    name,
    environment: Type.Literal("wecom"),
    purpose: Type.Optional(Type.Literal("customer_followup")),
    mode: Type.Optional(Type.Union([Type.Literal("manual"),Type.Literal("automatic")])),
    bindings: Type.Optional(Type.Array(FormBindingSchema, { maxItems: 12 })),
    completion: Type.Optional(
      Type.Object(
        { button: buttonId, receipt: Type.Literal("followup.submitted") },
        strict,
      ),
    ),
    mainAction: Type.Union([Type.Object({ id, version }, strict), Type.Null()]),
    workbenchOrder: Type.Optional(Type.Array(buttonId, { uniqueItems: true, maxItems: 12 })),
    sidebarOrder: Type.Optional(Type.Array(buttonId, { uniqueItems: true, maxItems: 12 })),
    components: Type.Array(ExecutionComponentSchema, { maxItems: 12 }),
  },
  strict,
);
export type ExecutionTemplateDefinition = Static<
  typeof ExecutionTemplateDefinitionSchema
>;
