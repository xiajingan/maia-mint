import { Type, type Static } from "typebox";
import { IdSchema as id } from "../contracts/ids.js";
import { AssetVersionSchema as version } from "../contracts/action-delivery.js";
const name = Type.String({ minLength: 1, maxLength: 128 });
const strict = { additionalProperties: false };
export const ExecutionComponentSchema = Type.Object(
  {
    id: Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,47}$" }),
    type: Type.Union([
      Type.Literal("info"),
      Type.Literal("contact"),
      Type.Literal("text"),
      Type.Literal("input"),
      Type.Literal("checkbox"),
      Type.Literal("button"),
    ]),
    version: Type.Literal(1),
    label: name,
    field: Type.Optional(Type.Union([
      Type.Literal("task_name"), Type.Literal("task_status"),
      Type.Literal("account"), Type.Literal("customer"), Type.Literal("execution_phase"),
    ])),
    phases: Type.Optional(Type.Array(Type.Union([
      Type.Literal("preparing"), Type.Literal("running"), Type.Literal("completed"),
    ]), { minItems: 1, maxItems: 3, uniqueItems: true })),
    content: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    source: Type.Optional(Type.String({ maxLength: 56 })),
    required: Type.Optional(Type.Boolean()),
    placeholder: Type.Optional(name),
    action: Type.Optional(
      Type.Union([
        Type.Literal("validate"),
        Type.Literal("reset"),
        Type.Literal("bind"),
        Type.Literal("invoke"),
        Type.Literal("fill"),
        Type.Literal("next"),
      ]),
    ),
    reloginLabel: Type.Optional(name),
  },
  strict,
);
const buttonId = ExecutionComponentSchema.properties.id;
export const FocusEventSchema = Type.Union([Type.Literal("click"), Type.Literal("success")]);
export const FocusPagesSchema = Type.Array(Type.Object({
  id: buttonId,
  componentIds: Type.Array(buttonId, { maxItems: 12, uniqueItems: true }),
  advance: Type.Array(Type.Object({
    componentId: buttonId,
    on: FocusEventSchema,
  }, strict), { maxItems: 12, uniqueItems: true }),
}, strict), { minItems: 1, maxItems: 12 });
export const PhaseFactSchema = Type.Union([
  Type.Literal("form.ready"), Type.Literal("content.ready"), Type.Literal("contact.opened"),
]);
export const CompletionReceiptSchema = Type.Union([
  Type.Literal("followup.submitted"), Type.Literal("chat.handoff"),
]);
export const PhaseRulesSchema = Type.Object({
  running: Type.Object({
    match: Type.Union([Type.Literal("all"), Type.Literal("any")]),
    conditions: Type.Array(Type.Object({
      fact: PhaseFactSchema,
      componentId: Type.Optional(buttonId),
    }, strict), { minItems: 1, maxItems: 2, uniqueItems: true }),
  }, strict),
  completed: Type.Object({
    componentId: buttonId,
    receipt: CompletionReceiptSchema,
  }, strict),
}, strict);
export type PhaseRules = Static<typeof PhaseRulesSchema>;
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
    phaseRules: Type.Optional(PhaseRulesSchema),
    focusPages: Type.Optional(FocusPagesSchema),
    bindings: Type.Optional(Type.Array(FormBindingSchema, { maxItems: 12 })),
    mainAction: Type.Union([Type.Object({ id, version }, strict), Type.Null()]),
    targetOnly: Type.Optional(Type.Array(buttonId, { uniqueItems: true, maxItems: 12 })),
    requireFilled: Type.Optional(Type.Array(buttonId, { uniqueItems: true, maxItems: 12 })),
    workbenchOrder: Type.Optional(Type.Array(buttonId, { uniqueItems: true, maxItems: 12 })),
    sidebarOrder: Type.Optional(Type.Array(buttonId, { uniqueItems: true, maxItems: 12 })),
    components: Type.Array(ExecutionComponentSchema, { maxItems: 12 }),
  },
  strict,
);
export type ExecutionTemplateDefinition = Static<
  typeof ExecutionTemplateDefinitionSchema
>;
