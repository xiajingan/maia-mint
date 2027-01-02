import { Type } from "typebox";
import { Check } from "typebox/value";
import {
  CompletionReceiptSchema, ExecutionComponentSchema, FormBindingSchema, PhaseFactSchema, FocusEventSchema,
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
  focusEvents: Type.Optional(Type.Array(Type.Object({
    on: FocusEventSchema, name: description, description,
  }, strict))),
  componentActions: Type.Optional(Type.Array(Type.Object({
    action: Type.Union([Type.Literal("open"), Type.Literal("next"), Type.Literal("fill"),
      Type.Literal("invoke"), Type.Literal("reset"), Type.Literal("validate")]),
    componentType: Type.Union([Type.Literal("contact"), Type.Literal("button")]),
    name: description, description, events: Type.Array(FocusEventSchema, { minItems: 1, uniqueItems: true }),
  }, strict))),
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
function validateComponents(def: Definition, draft: boolean) {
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
      (!draft && c.type === "text" && !c.content?.trim() && c.source !== "task.text")
    )
      incompatible();
  }
}

export function validateFocus(def: Definition, draft: boolean) {
  const pages = def.focusPages;
  if (!pages || def.phaseRules || def.workbenchOrder || def.sidebarOrder || def.targetOnly ||
      def.components.some(c => c.phases || (c.type === "info") !== (c.field !== undefined)) ||
      new Set(pages.map(p => p.id)).size !== pages.length) incompatible();
  const components = new Map(def.components.map(c => [c.id, c]));
  const order = new Map<string, number>();
  for (const [index, page] of pages.entries()) {
    if (["constructor", "__proto__", "prototype"].includes(page.id)) incompatible();
    for (const id of page.componentIds) {
      if (!components.has(id) || order.has(id)) incompatible();
      order.set(id, index);
    }
    if (draft) continue;
    if (!page.componentIds.length || !!page.advance.length !== (index < pages.length - 1)) incompatible();
    const seen = new Set<string>();
    for (const { componentId, on } of page.advance) {
      const c = components.get(componentId);
      const trigger = catalog.componentActions.find(a => a.componentType === c?.type &&
        a.action === (c.type === "contact" ? "open" : c.action));
      if (seen.has(componentId) || order.get(componentId) !== index || !trigger?.events.includes(on))
        incompatible();
      seen.add(componentId);
    }
  }
  if (order.size !== components.size) incompatible();
  const followup = def.purpose === "customer_followup";
  if (followup) validateForm(def, draft);
  else {
    validateComponents(def, draft);
    if (def.bindings || def.requireFilled || def.components.some(c => c.action === "invoke")) incompatible();
  }
  const pageOf = (id: string) => order.get(id) ?? -1;
  for (const c of def.components) {
    if (c.type !== "text" && c.action !== "fill" && c.source !== undefined) incompatible();
    if (draft) continue;
    if (c.type === "text" && c.source !== undefined &&
        (followup || c.source !== "task.text" || c.content !== undefined)) incompatible();
    if (c.action === "next" && !pages[pageOf(c.id)]!.advance.some(a => a.componentId === c.id)) incompatible();
    if (c.action === "fill") {
      if (!followup && c.source === "task.text") continue;
      const text = c.source?.endsWith(".content") ? components.get(c.source.slice(0, -8)) : undefined;
      if (text?.type !== "text" || pageOf(text.id) > pageOf(c.id) ||
          (followup ? !text.content : text.source !== "task.text")) incompatible();
    }
  }
  if (draft) return;
  for (const binding of def.bindings ?? []) {
    if (Object.values(binding.inputs).some(ref => pageOf(ref.split(".")[0]!) > pageOf(binding.button)))
      incompatible();
  }
  if (def.requireFilled?.some(id => !def.bindings?.some(b => b.button === id))) incompatible();
  const contacts = def.components.filter(c => c.type === "contact");
  const finishes = followup ? [submission(def).button] : def.components.filter(c => c.action === "fill").map(c => c.id);
  if (contacts.length !== 1 || finishes.length !== 1) incompatible();
  const contact = contacts[0]!.id, finish = finishes[0]!;
  const openPage = pageOf(contact), finishPage = pageOf(finish);
  if (followup) {
    const notes = def.bindings?.find(b => b.button === finish)?.inputs.notes;
    if (notes?.endsWith(".value")) {
      const source = notes.split(".")[0]!;
      const from = pageOf(source);
      if (from < finishPage && (!components.get(source)?.required ||
          pages[from]?.advance.some(a => components.get(a.componentId)?.action === "reset"))) incompatible();
    }
  }
  if (openPage > finishPage) incompatible();
  // Leaving a page is irreversible. The only way past a required operation
  // is to run it. On a shared chat page, opening must leave fill reachable.
  if (!followup && openPage < finishPage &&
      pages[openPage]!.advance.some(rule => rule.componentId !== contact)) incompatible();
  if (pages[finishPage]!.advance.some(rule => rule.componentId !== finish)) incompatible();
}

export function validateForm(def: Definition, draft: boolean) {
  const executor = def.mainAction ? "automatic" : "manual";
  const components = new Map(def.components.map((c) => [c.id, c]));
  validateComponents(def, draft);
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

// Compare before trimming submitted notes. Only a successful save that actually
// advances needs to supply values to Stem for later bindings.
export function focusSources(
  template: Pick<Definition, "focusPages" | "bindings">,
  binding: NonNullable<Definition["bindings"]>[number],
  values: Record<string, unknown>,
  frozen?: Record<string, string | boolean>,
) {
  const pages = template.focusPages;
  if (!pages) return;
  const pageOf = (id: string) => pages.findIndex(page => page.componentIds.includes(id));
  const index = pageOf(binding.button);
  const page = pages[index];
  if (!page) incompatible();
  const advance = binding.operation.id === "mint.followup.save" &&
    page.advance.some(a => a.componentId === binding.button && a.on === "success");
  const sources: Partial<Mapping> = {};
  for (const ref of dynamicSources(binding.inputs)) {
    const from = pageOf(ref.split(".")[0]!);
    if (from < 0 || from > index) incompatible();
    if (from < index) {
      if (frozen?.[ref] !== field(values, ref)) throw new MudError("CONFLICT");
    } else if (advance && template.bindings?.some(other =>
      pageOf(other.button) > index && dynamicSources(other.inputs).includes(ref))) {
      if (binding.inputs.notes === ref) {
        const text = field(values, ref);
        if (typeof text !== "string" || !text.trim()) throw new MudError("INVALID_INPUT");
        sources.notes = ref;
      }
      else sources.needsFollowUp = ref;
    }
  }
  return Object.keys(sources).length ? sources : undefined;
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
