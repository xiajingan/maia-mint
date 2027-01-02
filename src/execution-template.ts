import { validateForm, followupTemplate, validatePhaseRules } from "./template-operations.js";
import { Check } from "typebox/value";
import {
  ExecutionTemplateDefinitionSchema,
  type ExecutionTemplateDefinition as Template,
} from "./template-definition.js";
import { builtinIds } from "../domain/work-builtins.js";
import { MudError } from "../domain/errors.js";

export function orderedComponents<T extends { id: string }>(
  template: { components: T[]; workbenchOrder?: string[]; sidebarOrder?: string[] },
  sidebar: boolean,
): T[] {
  const { components } = template;
  const order = sidebar ? template.sidebarOrder : template.workbenchOrder;
  if (!order) return components;
  const members = new Set(order);
  const visible = components.filter(c => members.has(c.id));
  if (members.size !== order.length || visible.length !== order.length)
    throw new MudError("INCOMPATIBLE");
  return visible;
}

// The navigation endpoint only needs the preparing state. The live endpoint
// also needs completion hints to render a confirmed receipt before the next poll.
export function phaseComponents<T extends { type: string; phases?: readonly string[] }>(
  template: { components: T[] }, live: boolean,
): T[] {
  if (live) return template.components;
  return template.components.filter(c =>
    c.type === "contact" || c.type === "info" && c.phases?.includes("preparing"));
}

export const bindingTemplateId = "33";

export function defaultBindingTemplate(): Template {
  return {
    name: "绑定企微账号",
    environment: "wecom",
    mainAction: { id: builtinIds.bind, version: 1 },
    components: [
      {
        id: "code",
        type: "input",
        version: 1,
        required: true,
        label: "绑定码",
        reloginLabel: "重新核验绑定码",
        placeholder: "请输入本轮绑定码",
      },
      {
        id: "submit",
        type: "button",
        version: 1,
        label: "提交",
        action: "bind",
      },
    ],
  };
}

// An ordinary draft may be incomplete. Neither drafts nor published definitions
// may introduce a binding capability or change the controlled form's anchors.
export function validateTemplate(
  template: Template,
  binding: boolean,
  draft = false,
) {
  validateDefinition(template, binding, draft);
  if (!draft && !template.mainAction) throw new MudError("INCOMPATIBLE");
}

// Manual execution snapshots omit the action, including ones created from
// templates with automatic delivery. Retain all form and purpose checks.
export function validateTemplateSnapshot(template: Template) {
  validateDefinition(template, false, false);
}

function validateDefinition(template: Template, binding: boolean, draft: boolean) {
  if (!Check(ExecutionTemplateDefinitionSchema, template))
    throw new MudError("INVALID_INPUT");
  if (binding !== (template.mainAction?.id === builtinIds.bind))
    throw new MudError("FORBIDDEN");
  const { components } = template;
  if (new Set(components.map((c) => c.id)).size !== components.length)
    throw new MudError("INCOMPATIBLE");
  if (binding && template.phaseRules) throw new MudError("FORBIDDEN");
  validatePhaseRules(template, draft);
  for (const part of components) {
    if ((part.type === "info") !== (part.field !== undefined) || (binding && part.type === "info"))
      throw new MudError("INCOMPATIBLE");
    if (!part.phases) continue;
    if (template.targetOnly?.includes(part.id)) throw new MudError("INCOMPATIBLE");
    if (part.type === "info") continue;
    const phases = part.phases;
    if (template.purpose !== "customer_followup" || part.type === "contact" ||
        phases.length !== 1 || phases[0] !== "running")
      throw new MudError("INCOMPATIBLE");
  }
  const sidebar = orderedComponents(template, true);
  const workbench = draft && !components.length ? [] : orderedComponents(template, false);
  if (!draft && (!sidebar.length || !workbench.length || new Set([...sidebar, ...workbench]).size !== components.length))
    throw new MudError("INCOMPATIBLE");
  if (!draft && workbench.some(c => c.type === "info" && !sidebar.includes(c) &&
      (c.phases ? !c.phases.includes("preparing") : c.field === "execution_phase")))
    throw new MudError("INCOMPATIBLE");
  if (binding && (workbench[0]?.id !== "code" || workbench.at(-1)?.id !== "submit"))
    throw new MudError("INCOMPATIBLE");
  if (template.purpose === "customer_followup") {
    if (binding) throw new MudError("FORBIDDEN");
    if (template.targetOnly?.some(id =>
      !sidebar.some(c => c.id === id && c.type !== "contact" && !workbench.includes(c))) ||
      template.requireFilled?.some(id =>
        !components.some(c => c.id === id && c.type === "button" && c.action === "invoke") ||
        !template.bindings?.some(b => b.button === id)))
      throw new MudError("INCOMPATIBLE");
    if (!draft && (
      !workbench.some(c => c.type === "contact") || workbench.some(c => c.type !== "contact" && c.type !== "info") ||
      components.filter(c => c.type === "contact").length !== 1 ||
      !sidebar.some(c => c.type === "contact") ||
      components.some(c => c.type !== "info" && !sidebar.includes(c))
    )) throw new MudError("INCOMPATIBLE");
    return validateForm(template, draft);
  }
  if (
    template.targetOnly || template.requireFilled || template.bindings ||
    components.some((c) => c.action === "invoke")
  )
    throw new MudError("INVALID_INPUT");
  const code = components[0];
  const submit = components.at(-1);
  if (
    binding &&
    (sidebar[0] !== code || sidebar.at(-1) !== submit ||
      code?.id !== "code" ||
      code.type !== "input" ||
      !code.required ||
      !code.reloginLabel ||
      submit?.id !== "submit" ||
      submit.type !== "button" ||
      submit.action !== "bind")
  )
    throw new MudError("INCOMPATIBLE");
  for (const c of components) {
    if (c.action === "bind" && (!binding || c !== submit))
      throw new MudError("FORBIDDEN");
    if (
      !c.label.trim() ||
      c.content !== undefined ||
      (c.placeholder !== undefined &&
        (c.type !== "input" || !c.placeholder.trim())) ||
      (c.reloginLabel !== undefined &&
        (!binding || c !== code || !c.reloginLabel.trim())) ||
      (c.required !== undefined &&
        c.type !== "input" &&
        c.type !== "checkbox") ||
      (c.type === "button") !== (c.action !== undefined) ||
      (binding &&
        (c.type === "contact" ||
          c.type === "text" ||
          (c !== code && c.required)))
    )
      throw new MudError("INCOMPATIBLE");
  }
  if (
    !binding &&
    !draft &&
    (!workbench.some(c => c.type === "contact") || !sidebar.some(c => c.type === "contact") ||
      !sidebar.some(c => c.type === "text") ||
      components.filter((c) => c.type === "contact").length !== 1 ||
      components.filter((c) => c.type === "text").length !== 1)
  )
    throw new MudError("INCOMPATIBLE");
}

export function addTaskTemplates(
  add: (
    id: string,
    kind: "template",
    version: number,
    template: Template,
  ) => void,
) {
  const template: Template = {
    name: "客户单聊文本",
    workbenchOrder: ["who"],
    environment: "wecom",
    mainAction: { id: "26", version: 1 },
    components: [
      { id: "who", type: "contact", version: 1, label: "打开任务会话" },
      { id: "body", type: "text", version: 1, label: "填入草稿" },
    ],
  };
  add("25", "template", 1, template);
  add("34", "template", 1, followupTemplate());
  add(bindingTemplateId, "template", 1, defaultBindingTemplate());
}
