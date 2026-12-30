import { test, expect, vi } from "vitest";
import Fastify from "fastify";
import { registerTemplateOperations } from "../src/mint/template-routes.js";
import { safeError } from "../src/http/errors.js";
import { MudError } from "../src/domain/errors.js";
import { orderedComponents, validateTemplate, defaultBindingTemplate } from "../src/mint/execution-template.js";
import { followupTemplate, mapFollowup, dynamicSources, formValues, catalog } from "../src/mint/template-operations.js";

test("目录要求本空间使用权，Sage 与技能使用同一份无凭据契约", async () => {
  const app = Fastify();
  const user = { tenantId: "10", userId: "11" };
  const assertUse = vi.fn().mockRejectedValueOnce(new MudError("FORBIDDEN"));
  app.setErrorHandler((error, req, reply) => {
    const response = safeError(error, req.id);
    return reply.code(response.status).send(response.body);
  });
  registerTemplateOperations(app, async () => user, { assertUse });
  const base = "/api/mint/v1/execution-templates/authoring-catalog?workspaceId=";
  try {
    expect((await app.inject(base + "12")).statusCode).toBe(404);
    expect((await app.inject(base + "10")).statusCode).toBe(403);
    const response = await app.inject(base + "10");
    expect(response.json()).toEqual(catalog);
    expect(assertUse).toHaveBeenCalledTimes(2);
    expect(catalog.components.map(c => c.type)).toEqual(["contact", "text", "input", "checkbox", "button"]);
    expect(catalog.operations.every(op => op.inputs.every(p => p.description.trim()))).toBe(true);
  } finally {
    await app.close();
  }
});

function custom() {
  const template = followupTemplate();
  template.components.push(
    { id: "contact", type: "contact", version: 1, label: "打开客户会话" },
    { id: "reply", type: "text", version: 1, label: "快捷回复", content: "下周联系" },
  );
  template.sidebarOrder = template.components.map(c => c.id).reverse();
  return template;
}

test("工作台和侧栏须为同一组件集合，绑定保留两个受控锚点", () => {
  const t = custom();
  validateTemplate(t, false);
  expect(orderedComponents(t, true).map(c => c.id)).toEqual(t.sidebarOrder);
  expect(orderedComponents(t, false)).toBe(t.components);
  for (const order of [[], [...t.sidebarOrder, "ghost"], t.sidebarOrder.with(1, "ghost"), t.sidebarOrder.with(1, "reply")])
    expect(() => validateTemplate({ ...t, sidebarOrder: order }, false)).toThrow();
  const binding = defaultBindingTemplate();
  expect(() => validateTemplate({ ...binding, sidebarOrder: ["submit", "code"] }, true)).toThrow();
  expect(() => validateTemplate({ ...t, components: t.components.map(c => ({...c, content:"x"})) }, false)).toThrow();
});

test.each([["reply.content","下周联系"], ["reply.label","快捷回复"], ["contact.label","打开客户会话"]])(
  "人工静态映射 %s 由固定快照解析，客户端覆盖无效",
  (notes, expected) => {
    const t = custom();
    const mapping = { notes };
    t.bindings.forEach(b => { b.inputs = mapping; });
    expect(() => validateTemplate(t, false)).toThrow();
    t.mode = "manual";
    t.mainAction = null;
    validateTemplate(t, false);
    expect(dynamicSources(mapping)).toEqual([]);
    const record = mapFollowup(mapping, {}, true, t.components);
    expect(record).toEqual({notes:expected, needsFollowUp:false});
    expect(formValues(mapping,record)).toEqual({});
    expect(() => mapFollowup(mapping, {reply:{value:"冒用"}}, true,t.components)).toThrow();
    for (const invalid of ["reply.value","contact.content","ghost.label","reply.label.foo","reply.__proto__"]) {
      mapping.notes = invalid;
      expect(() => validateTemplate(t, false)).toThrow();
    }
  },
);
test("绑定接口不能跨用途调用，自动动作仍需真实输入目标", () => {
  const t = custom();
  const operation = { id:"mud.account.bind", version:1 };
  t.bindings[0].operation = operation;
  expect(() => validateTemplate(t, false)).toThrow();
  const other = custom();
  for (const b of other.bindings) b.inputs.notes = "reply.content";
  expect(() => validateTemplate(other, false)).toThrow();
});

test("人工确认允许单按钮映射自身名称，运行时不要求额外字段", () => {
  const template = followupTemplate();
  const submit = template.components.at(-1);
  submit.label = "已完成跟进";
  const source = { notes:"submit.label" };
  const t = { ...template, mode:"manual", mainAction:null, components:[submit],
    bindings:[{ ...template.bindings.at(-1), inputs:source }] };
  validateTemplate(t, false);
  expect(mapFollowup(source, {}, true, t.components)).toEqual({ notes:submit.label, needsFollowUp:false });
});
