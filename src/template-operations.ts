import { Type } from "typebox";
import { Check } from "typebox/value";
import {
  CompletionReceiptSchema, ExecutionComponentSchema, FormBindingSchema, PhaseFactSchema,
  PhaseRulesSchema, type PhaseRules, type ExecutionTemplateDefinition as Definition,
} from "./template-definition.js";
import { MudError } from "../domain/errors.js";
import catalog from "./template-catalog.json" with { type: "json" };

const strict = { additionalProperties: false };
const parameter = {
  name: Type.String(),
  type: Type.Union([Type.Literal("boolean"), Type.Literal("string")]),
  description: Type.String(),
};
const purpose = Type.Union([Type.Literal("single_chat"), Type.Literal("customer_followup")]);
const description = Type.String({ minLength: 1 });
const phaseConditions = Type.Array(Type.Object({
  fact: PhaseFactSchema, name: description, description,
  purposes: Type.Array(purpose, { minItems: 1, uniqueItems: true }),
  componentType: Type.Optional(Type.Literal("contact")),
}, strict), { minItems: 3, uniqueItems: true });
const completionReceipts = Type.Array(Type.Object({
  receipt: CompletionReceiptSchema, name: description, description, purpose,
  componentType: Type.Union([Type.Literal("button"), Type.Literal("text")]),
  operationId: Type.Union([Type.Literal("mint.followup.submit"), Type.Literal("stem.sidebar_draft")]),
}, strict), { minItems: 2, uniqueItems: true });
export const CatalogSchema = Type.Object({
  phaseConditions: Type.Optional(phaseConditions),
  completionReceipts: Type.Optional(completionReceipts),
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
if (!Check(CatalogSchema, catalog) || !Check(phaseConditions, catalog.phaseConditions) ||
    !Check(completionReceipts, catalog.completionReceipts) ||
    new Set(catalog.phaseConditions.map(c => c.fact)).size !== catalog.phaseConditions.length ||
    new Set(catalog.completionReceipts.map(c => c.receipt)).size !== catalog.completionReceipts.length ||
    catalog.completionReceipts.some(r => r.purpose === "customer_followup"
      ? r.componentType !== "button" || !catalog.operations.some(o =>
          o.id === r.operationId && o.purpose === r.purpose && o.receipt === r.receipt && o.eligibleForCompletion)
      : r.componentType !== "text" || r.operationId !== "stem.sidebar_draft" || r.receipt !== "chat.handoff"))
  throw new Error("Invalid template authoring catalog");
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
type PhaseSource = Pick<Definition, "components" | "bindings" | "purpose" | "phaseRules">;

// A contact click may affect display. Only a registered business receipt can
// complete the item, and it must belong to this template's own component.
function completionSource(def: PhaseSource): PhaseRules["completed"] {
  if (def.purpose === "customer_followup") {
    const entries = def.bindings?.filter(b => catalog.operations.some(op =>
      op.id === b.operation.id && op.purpose === def.purpose && op.eligibleForCompletion &&
      op.receipt === "followup.submitted"));
    const button = entries?.[0]?.button;
    if (!button || entries?.length !== 1 ||
        !def.components.some(c => c.id === button && c.type === "button" && c.action === "invoke"))
      incompatible();
    return { componentId: button, receipt: "followup.submitted" };
  }
  const body = def.components.filter(c => c.type === "text");
  if (body.length !== 1) incompatible();
  return { componentId: body[0]!.id, receipt: "chat.handoff" };
}

// Derive defaults for legacy publications without editing their signed payload.
export function defaultPhaseRules(def: PhaseSource): PhaseRules {
  const fact = def.purpose === "customer_followup" ? "form.ready" : "content.ready";
  return {
    running: { match: "all", conditions: [{ fact }] },
    completed: completionSource(def),
  };
}

export function validatePhaseRules(def: PhaseSource, draft = false) {
  const rules = def.phaseRules;
  if (!rules) return;
  if (!Check(PhaseRulesSchema, rules)) throw new MudError("INVALID_INPUT");
  const use = def.purpose ?? "single_chat";
  const seen = new Set<string>();
  for (const { fact, componentId } of rules.running.conditions) {
    const condition = catalog.phaseConditions.find(c => c.fact === fact && c.purposes.includes(use));
    if (!condition || seen.has(fact)) incompatible();
    seen.add(fact);
    if (condition.componentType) {
      if (!componentId || !def.components.some(c => c.id === componentId && c.type === condition.componentType))
        incompatible();
    } else if (componentId !== undefined) incompatible();
  }
  const { componentId, receipt } = rules.completed;
  const completion = catalog.completionReceipts.find(r => r.receipt === receipt && r.purpose === use);
  const part = def.components.find(c => c.id === componentId);
  if (!completion || (part && part.type !== completion.componentType)) incompatible();
  if (draft) {
    // Authors may still be wiring the selected button. A save is never eligible.
    if (def.bindings?.some(b => b.button === componentId && b.operation.id !== completion.operationId))
      incompatible();
    return;
  }
  const expected = completionSource(def);
  if (expected.componentId !== componentId || expected.receipt !== receipt) incompatible();
}

export function submission(def: PhaseSource) {
  const expected = completionSource(def);
  const selected = def.phaseRules?.completed ?? expected;
  if (selected.receipt !== "followup.submitted" || expected.receipt !== selected.receipt ||
      selected.componentId !== expected.componentId)
    incompatible();
  return { button: selected.componentId, receipt: selected.receipt };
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
