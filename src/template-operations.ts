import { Type } from "typebox";
import type { ExecutionTemplateDefinition as Definition } from "./template-definition.js";
import { MudError } from "../domain/errors.js";

const strict = { additionalProperties: false };
const inputs = [
  { key: "notes", name: "跟进内容", type: "string", required: true },
  {
    key: "needsFollowUp",
    name: "需要后续跟进",
    type: "boolean",
    required: false,
  },
];
export const operations = [
  {
    id: "mint.followup.save",
    name: "保存跟进记录",
    effect: "保存本人的草稿，继续停留在当前客户",
    receipt: "followup.saved",
    eligibleForCompletion: false,
  },
  {
    id: "mint.followup.submit",
    name: "提交跟进记录",
    effect: "正式提交，完成当前执行项",
    receipt: "followup.submitted",
    eligibleForCompletion: true,
  },
].map((operation) => ({
  ...operation,
  version: 1 as const,
  inputs,
  modes: ["manual"],
  purpose: "customer_followup" as const,
}));
export const CatalogSchema = Type.Object(
  {
    operations: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          version: Type.Literal(1),
          name: Type.String(),
          effect: Type.String(),
          receipt: Type.String(),
          eligibleForCompletion: Type.Boolean(),
          purpose: Type.Literal("customer_followup"),
          modes: Type.Array(Type.String()),
          inputs: Type.Array(
            Type.Object(
              {
                key: Type.String(),
                name: Type.String(),
                type: Type.String(),
                required: Type.Boolean(),
              },
              strict,
            ),
          ),
        },
        strict,
      ),
    ),
  },
  strict,
);
function incompatible(): never {
  throw new MudError("INCOMPATIBLE");
}
export function validateForm(def: Definition, draft: boolean) {
  if (def.mode !== "manual" || def.mainAction !== null) incompatible();
  const components = new Map(def.components.map((c) => [c.id, c]));
  for (const c of def.components) {
    if (
      ["constructor", "__proto__", "prototype"].includes(c.id) ||
      !["input", "checkbox", "button"].includes(c.type) ||
      c.action === "bind" ||
      c.reloginLabel ||
      !c.label.trim() ||
      (c.type === "button") !== (c.action !== undefined) ||
      (c.placeholder !== undefined && c.type !== "input") ||
      (c.required !== undefined && c.type === "button")
    )
      incompatible();
  }
  if (draft) return;
  const bindings = def.bindings ?? [];
  const ids = new Set(bindings.map((b) => b.button));
  if (
    ids.size !== bindings.length ||
    def.components.some((c) => c.action === "invoke" && !ids.has(c.id))
  )
    incompatible();
  const first = bindings[0]?.inputs;
  let ends = 0;
  for (const b of bindings) {
    const op = operations.find(
      (o) => o.id === b.operation.id && o.version === b.operation.version,
    );
    if (!op || components.get(b.button)?.action !== "invoke") incompatible();
    const { notes, needsFollowUp } = b.inputs;
    if (
      !first ||
      first.notes !== notes ||
      first.needsFollowUp !== needsFollowUp ||
      !notes.endsWith(".value") ||
      components.get(notes.slice(0, -6))?.type !== "input" ||
      !needsFollowUp.endsWith(".checked") ||
      components.get(needsFollowUp.slice(0, -8))?.type !== "checkbox"
    )
      incompatible();
    if (op.eligibleForCompletion) {
      ends++;
      if (
        def.completion?.button !== b.button ||
        def.completion.receipt !== op.receipt
      )
        incompatible();
    }
  }
  if (ends !== 1) incompatible();
}
type Mapping = { notes: string; needsFollowUp: string };
function field(values: Record<string, unknown>, ref: string) {
  const [id, key] = ref.split(".");
  const row = id && Object.hasOwn(values, id) ? values[id] : null;
  if (
    !row ||
    typeof row !== "object" ||
    !key ||
    Object.keys(row).length !== 1 ||
    !Object.hasOwn(row, key)
  )
    throw new MudError("INVALID_INPUT");
  return (row as Record<string, unknown>)[key];
}
export function mapFollowup(
  mapping: Mapping,
  values: Record<string, unknown>,
  submit: boolean,
) {
  const raw = field(values, mapping.notes),
    flag = field(values, mapping.needsFollowUp);
  if (
    Object.keys(values).length !== 2 ||
    typeof raw !== "string" ||
    typeof flag !== "boolean" ||
    (submit && !raw.trim()) ||
    Array.from(raw).length > 2000 ||
    /\p{Surrogate}/u.test(raw)
  )
    throw new MudError("INVALID_INPUT");
  return { notes: submit ? raw.trim() : raw, needsFollowUp: flag };
}
export function formValues(
  mapping: Mapping,
  record: { notes: string; needsFollowUp: boolean },
) {
  return {
    [mapping.notes.slice(0, -6)]: { value: record.notes },
    [mapping.needsFollowUp.slice(0, -8)]: { checked: record.needsFollowUp },
  };
}

export function followupTemplate(): Definition {
  return {
    name: "客户跟进记录",
    environment: "wecom",
    mainAction: null,
    purpose: "customer_followup",
    mode: "manual",
    components: [
      {
        id: "notes",
        type: "input",
        version: 1,
        label: "跟进内容",
        placeholder: "记录沟通情况和下一步安排",
        required: true,
      },
      { id: "follow", type: "checkbox", version: 1, label: "需要后续跟进" },
      {
        id: "save",
        type: "button",
        version: 1,
        label: "保存",
        action: "invoke",
      },
      {
        id: "submit",
        type: "button",
        version: 1,
        label: "提交并完成",
        action: "invoke",
      },
    ],
    bindings: [
      {
        button: "save",
        operation: { id: "mint.followup.save", version: 1 },
        inputs: { notes: "notes.value", needsFollowUp: "follow.checked" },
      },
      {
        button: "submit",
        operation: { id: "mint.followup.submit", version: 1 },
        inputs: { notes: "notes.value", needsFollowUp: "follow.checked" },
      },
    ],
    completion: { button: "submit", receipt: "followup.submitted" },
  };
}
