import { Type } from "typebox";
import { Check } from "typebox/value";
import { ExecutionComponentSchema, FormBindingSchema, type ExecutionTemplateDefinition as Definition } from "./template-definition.js";
import { MudError } from "../domain/errors.js";
import catalog from "./template-catalog.json" with { type: "json" };

const strict = { additionalProperties: false };
const parameter = {
  name: Type.String(),
  type: Type.Union([Type.Literal("boolean"), Type.Literal("string")]),
  description: Type.String(),
};
export const CatalogSchema = Type.Object({
  components: Type.Array(Type.Object({
    type: ExecutionComponentSchema.properties.type,
    environment: Type.Literal("wecom"),
    name: Type.String(), description: Type.String(),
    outputs: Type.Array(Type.Object({
      ...parameter,
      key: Type.Union([Type.Literal("label"), Type.Literal("value"), Type.Literal("checked"), Type.Literal("content")]),
    }, strict)),
  }, strict)),
  operations: Type.Array(Type.Object({
    id: Type.Union([...FormBindingSchema.properties.operation.properties.id.anyOf, Type.Literal("mud.account.bind")]),
    name: Type.String(), effect: Type.String(), receipt: Type.String(), eligibleForCompletion: Type.Boolean(),
    purpose: Type.Union([Type.Literal("customer_followup"), Type.Literal("account_binding")]),
    modes: Type.Array(Type.Union([Type.Literal("manual"), Type.Literal("automatic")])),
    inputs: Type.Array(Type.Object({
      ...parameter,
      key: Type.Union([Type.Literal("notes"), Type.Literal("needsFollowUp"), Type.Literal("code")]),
      required: Type.Boolean(),
    }, strict)),
  }, strict)),
}, strict);
if (!Check(CatalogSchema, catalog)) throw new Error("Invalid template authoring catalog");
export { catalog };

function incompatible(): never {
  throw new MudError("INCOMPATIBLE");
}
type Component = Definition["components"][number];
type Mapping = NonNullable<Definition["bindings"]>[number]["inputs"];
function sourceType(components: Map<string, Component>, ref: string) {
  const [id, key, ...more] = ref.split(".");
  const part = id && components.get(id);
  if (!part || more.length || (key === "content" && !part.content)) incompatible();
  return catalog.components.find(c => c.type === part.type)?.outputs.find(o => o.key === key)?.type;
}
export function validateForm(def: Definition, draft: boolean) {
  const executor = def.mainAction ? "automatic" : "manual";
  const components = new Map(def.components.map((c) => [c.id, c]));
  for (const c of def.components) {
    if (
      ["constructor", "__proto__", "prototype"].includes(c.id) ||
      c.action === "bind" ||
      c.reloginLabel !== undefined ||
      !c.label.trim() ||
      (c.type === "button") !== (c.action !== undefined) ||
      (c.placeholder !== undefined && (c.type !== "input" || !c.placeholder.trim())) ||
      (c.required !== undefined && !["input", "checkbox"].includes(c.type)) ||
      (c.content !== undefined && c.type !== "text") ||
      (!draft && c.type === "text" && !c.content?.trim())
    )
      incompatible();
  }
  if (draft) return;
  const bindings = def.bindings ?? [];
  const ids = new Set(bindings.map((b) => b.button));
  if (ids.size !== bindings.length || def.components.some((c) => c.action === "invoke" && !ids.has(c.id)))
    incompatible();
  const first = bindings[0]?.inputs;
  let ends = 0;
  for (const b of bindings) {
    const op = catalog.operations.find(o => o.id === b.operation.id && o.purpose === def.purpose);
    if (!op || components.get(b.button)?.action !== "invoke") incompatible();
    // Saved drafts reopen in the same fields on either host.
    if (!first || first.notes !== b.inputs.notes || first.needsFollowUp !== b.inputs.needsFollowUp)
      incompatible();
    for (const input of op.inputs) {
      if (input.key !== "notes" && input.key !== "needsFollowUp") incompatible();
      const ref = b.inputs[input.key];
      if (ref === undefined ? input.required : sourceType(components, ref) !== input.type) incompatible();
    }
    if (op.eligibleForCompletion) {
      ends++;
      if (!op.modes.includes(executor) || op.receipt !== "followup.submitted")
        incompatible();
      // The current action supplies only notes. Optional fields stay empty.
      if (def.mainAction && def.components.some(c => c.required && c.id + ".value" !== b.inputs.notes))
        incompatible();
      // Celt has a real input target and a declared, unchecked follow-up flag.
      if (def.mainAction && (!b.inputs.notes.endsWith(".value") || !b.inputs.needsFollowUp))
        incompatible();
    }
  }
  if (ends !== 1) incompatible();
}
// The registered write contract decides which receipt advances the target.
// A template editor cannot designate a save or an arbitrary button as final.
export function submission(def: Pick<Definition, "bindings">) {
  const entries = def.bindings?.filter(b => catalog.operations.some(op =>
    op.id === b.operation.id && op.eligibleForCompletion && op.receipt === "followup.submitted"));
  if (entries?.length !== 1) incompatible();
  return { button: entries[0]!.button, receipt: "followup.submitted" as const };
}
function field(values: Record<string, unknown>, ref: string) {
  const [id, key] = ref.split(".");
  const row = id && Object.hasOwn(values, id) ? values[id] : null;
  if (!row || typeof row !== "object" || !key || Object.keys(row).length !== 1 || !Object.hasOwn(row, key))
    throw new MudError("INVALID_INPUT");
  return (row as Record<string, unknown>)[key];
}
export function dynamicSources(mapping: Mapping) {
  return Object.values(mapping).filter(ref => ref.endsWith(".value") || ref.endsWith(".checked"));
}
// Static text comes from the pinned server definition. An HTTP client cannot override it.
export function mapFollowup(mapping: Mapping, values: Record<string, unknown>, submit: boolean, components: Component[] = []) {
  const [id, key] = mapping.notes.split(".");
  const part = components.find(c => c.id === id);
  if (part?.type === "info") throw new MudError("INVALID_INPUT");
  const raw = key === "label" || key === "content" ? part?.[key] : field(values, mapping.notes);
  const flag = mapping.needsFollowUp ? field(values, mapping.needsFollowUp) : false;
  if (
    Object.keys(values).length !== dynamicSources(mapping).length ||
    typeof raw !== "string" ||
    typeof flag !== "boolean" ||
    (submit && !raw.trim()) ||
    Array.from(raw).length > 2000 ||
    /\p{Surrogate}/u.test(raw)
  )
    throw new MudError("INVALID_INPUT");
  return { notes: submit ? raw.trim() : raw, needsFollowUp: flag };
}
export function formValues(mapping: Mapping, record: { notes: string; needsFollowUp: boolean }) {
  return {
    ...(mapping.notes.endsWith(".value") && { [mapping.notes.slice(0, -6)]: { value: record.notes } }),
    ...(mapping.needsFollowUp && { [mapping.needsFollowUp.slice(0, -8)]: { checked: record.needsFollowUp } }),
  };
}

export function followupTemplate(): Definition {
  return {
    name: "客户跟进记录",
    environment: "wecom",
    mainAction: { id: "35", version: 1 },
    workbenchOrder: ["contact"],
    purpose: "customer_followup",
    components: [
      { id: "contact", type: "contact", version: 1, label: "打开会话" },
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
  };
}
