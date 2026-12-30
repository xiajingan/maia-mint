import { validateForm, followupTemplate } from "./template-operations.js";
import { Check } from "typebox/value";
import {
  ExecutionTemplateDefinitionSchema,
  type ExecutionTemplateDefinition as Template,
} from "./template-definition.js";
import { builtinIds } from "../domain/work-builtins.js";
import { MudError } from "../domain/errors.js";

export function orderedComponents<T extends { id: string }>(
  template: { components: T[]; sidebarOrder?: string[] },
  sidebar: boolean,
): T[] {
  const { components, sidebarOrder } = template;
  if (!sidebar || sidebarOrder === undefined) return components;
  const byId = new Map(components.map(c => [c.id, c]));
  if (components.length !== sidebarOrder.length || new Set(sidebarOrder).size !== components.length)
    throw new MudError("INCOMPATIBLE");
  return sidebarOrder.map(id => {
    const component = byId.get(id);
    if (!component) throw new MudError("INCOMPATIBLE");
    return component;
  });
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
  if (!Check(ExecutionTemplateDefinitionSchema, template))
    throw new MudError("INVALID_INPUT");
  if (binding !== (template.mainAction?.id === builtinIds.bind))
    throw new MudError("FORBIDDEN");
  const { components } = template;
  if (new Set(components.map((c) => c.id)).size !== components.length)
    throw new MudError("INCOMPATIBLE");
  const sidebar = orderedComponents(template, true);
  if (template.purpose === "customer_followup") {
    if (binding) throw new MudError("FORBIDDEN");
    return validateForm(template, draft);
  }
  if (
    template.mode ||
    template.bindings ||
    template.completion ||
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
    (components.filter((c) => c.type === "contact").length !== 1 ||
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
