import { test, expect, vi } from "vitest";
import Fastify from "fastify";
import { Check } from "typebox/value";
import { latestTemplate, FollowupTemplate, Template } from "../src/mint/execution-management.js";
import { registerTemplateOperations } from "../src/mint/template-routes.js";
import { safeError } from "../src/http/errors.js";
import { MudError } from "../src/domain/errors.js";
import { addTaskTemplates, focusTemplate } from "../src/mint/execution-template.js";
import { phaseComponents, orderedComponents, validateTemplate, validateTemplateSnapshot, defaultBindingTemplate } from "../src/mint/execution-template.js";
import {
  followupTemplate, mapFollowup, dynamicSources, formValues, catalog, defaultPhaseRules, submission, focusSources,
} from "../src/mint/template-operations.js";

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
    expect(catalog.components.map(c => c.type)).toEqual(["info", "contact", "text", "input", "checkbox", "button"]);
    expect(catalog.operations.every(op => op.inputs.every(p => p.description.trim()))).toBe(true);
    expect(catalog.phaseConditions).toMatchObject([
      { fact: "form.ready", purposes: ["customer_followup"] },
      { fact: "content.ready", purposes: ["single_chat"] },
      { fact: "contact.opened", purposes: ["single_chat", "customer_followup"], componentType: "contact" },
    ]);
    expect(catalog.completionReceipts).toMatchObject([
      { receipt: "followup.submitted", purpose: "customer_followup", operationId: "mint.followup.submit", componentType: "button" },
      { receipt: "chat.handoff", purpose: "single_chat", operationId: "stem.sidebar_draft", componentType: "text" },
    ]);
    for (const entry of [...catalog.phaseConditions, ...catalog.completionReceipts])
      expect(entry.name.trim() && entry.description.trim()).toBeTruthy();
  } finally {
    await app.close();
  }
});

function custom() {
  const template = followupTemplate();
  template.components.push(
    { id: "reply", type: "text", version: 1, label: "快捷回复", content: "下周联系" },
  );
  template.sidebarOrder = template.components.map(c => c.id).reverse();
  return template;
}

// TC-003
test("单聊和跟进共用信息阶段，人工与自动快照保留阶段和自定义文案", async () => {
  const info = ["execution_phase", "task_name", "account", "customer", "task_status"].map(field => ({
    id: field, field, type: "info", version: 1, label: "本次跟进已完成", phases: ["preparing", "completed"],
  }));
  const form = followupTemplate();
  const chat = { name: "单聊", environment: "wecom", mainAction: { id: "26", version: 1 },
    components: [form.components[0], { id: "body", type: "text", label: "正文", version: 1 }] };
  for (const definition of [form, chat]) {
    definition.components.push(...info);
    const publication = { definition, templateVersion: 1, manifestDigest: "a".repeat(64) };
    const resolve = async () => ({ ...publication, actionId: definition.mainAction.id, actionVersion: 1 });
    for (const mode of ["manual", "select"]) {
      const snapshot = await latestTemplate({ resolveManual: resolve, resolve }, {}, definition === chat ? "25" : "34", definition === form, mode);
      expect(snapshot.components.slice(-5)).toEqual(info);
      expect(snapshot.phaseRules).toEqual({
        running: { match: "all", conditions: [{ fact: definition === chat ? "content.ready" : "form.ready" }] },
        completed: definition === chat
          ? { componentId: "body", receipt: "chat.handoff" }
          : { componentId: "submit", receipt: "followup.submitted" },
      });
      expect(definition).not.toHaveProperty("phaseRules");
      const schema = definition === chat ? Template : FollowupTemplate;
      expect(Check(schema, snapshot)).toBe(true);
      const legacy = { ...snapshot };
      delete legacy.phaseRules;
      expect(Check(schema, legacy)).toBe(true);
      validateTemplateSnapshot({ ...definition, mainAction: mode === "manual" ? null : definition.mainAction });
    }
  }
  expect(catalog.components.find(c => c.type === "info")).toMatchObject({
    description: expect.stringContaining("执行阶段"), outputs: [],
  });
});

function configuredForm() {
  const t = custom();
  t.components.at(-2).id = "finish";
  t.bindings.at(-1).button = "finish";
  t.sidebarOrder = t.components.map(c => c.id);
  t.phaseRules = defaultPhaseRules(t);
  t.phaseRules.running.conditions.push({ fact: "contact.opened", componentId: "contact" });
  return t;
}

// TC-003
test.each(["all", "any"])("执行条件 %s 按实例和用途冻结，提交回执与选中按钮一致", async match => {
  const form = configuredForm();
  const chat = {
    name: "单聊", environment: "wecom", mainAction: { id: "26", version: 1 },
    components: [form.components[0], { id: "message", type: "text", label: "正文", version: 1 }],
  };
  chat.phaseRules = defaultPhaseRules(chat);
  chat.phaseRules.running.conditions.unshift({ fact: "contact.opened", componentId: "contact" });
  for (const definition of [form, chat]) {
    definition.phaseRules.running.match = match;
    const resolve = async () => ({
      definition, templateVersion: 1, manifestDigest: "a".repeat(64), actionId: definition.mainAction.id, actionVersion: 1,
    });
    for (const mode of ["manual", "select"]) {
      const snapshot = await latestTemplate({ resolveManual: resolve, resolve }, {}, "44", definition === form, mode);
      expect(Check(definition === form ? FollowupTemplate : Template, snapshot)).toBe(true);
      expect(snapshot.phaseRules).toEqual(definition.phaseRules);
      if (definition === form)
        expect(snapshot.completion).toEqual({ button: "finish", receipt: "followup.submitted" });
      else expect(snapshot.phaseRules.completed).toEqual({ componentId: "message", receipt: "chat.handoff" });
    }
    definition.phaseRules.running.conditions = [{ fact: "contact.opened", componentId: "contact" }];
    validateTemplateSnapshot(definition);
  }
  chat.phaseRules.completed.componentId = "contact";
  expect(() => validateTemplate(chat, false)).toThrow();
  chat.phaseRules = form.phaseRules;
  expect(() => validateTemplate(chat, false)).toThrow();
});

test("拒绝空、重复、跨用途、越权或无效实例条件，绑定模板禁止阶段规则", () => {
  const def = configuredForm();
  const binding = { ...defaultBindingTemplate(), phaseRules: def.phaseRules };
  for (const draft of [false, true]) expect(() => validateTemplate(binding, true, draft)).toThrow();
  const [system, opened] = def.phaseRules.running.conditions;
  for (const conditions of [
    [], [system, system], [opened, opened], [{ fact: "content.ready" }], [{ fact: "free.script" }],
    [{ ...system, componentId: "contact" }], [{ fact: "contact.opened" }],
    [{ ...opened, componentId: "removed" }], [{ ...opened, componentId: "reply" }],
    [{ ...system, script: "anything" }],
  ]) {
    const t = configuredForm();
    t.phaseRules.running.conditions = conditions;
    expect(() => validateTemplate(t, false)).toThrow();
    expect(() => validateTemplateSnapshot(t)).toThrow();
  }
  def.phaseRules.running.match = "none";
  expect(() => validateTemplate(def, false)).toThrow();
});

test("草稿可暂缺操作，发布、执行与提交不能用保存、悬空引用或别的业务回执", () => {
  const draft = configuredForm();
  draft.bindings.pop();
  validateTemplate(draft, false, true);
  expect(() => validateTemplate(draft, false)).toThrow();
  for (const completed of [
    { componentId: "save", receipt: "followup.saved" },
    { componentId: "save", receipt: "followup.submitted" },
    { componentId: "removed", receipt: "followup.submitted" },
    { componentId: "reply", receipt: "chat.handoff" },
    { componentId: "finish", receipt: "chat.handoff" },
  ]) {
    const t = configuredForm();
    t.phaseRules.completed = completed;
    expect(() => validateTemplate(t, false)).toThrow();
    expect(() => validateTemplateSnapshot(t)).toThrow();
    expect(() => submission(t)).toThrow();
  }
  const duplicate = configuredForm();
  duplicate.bindings[0].operation = duplicate.bindings[1].operation;
  expect(() => validateTemplate(duplicate, false)).toThrow();
});

// TC-003
test("准备阶段只给联系人和明确配置的只读信息，入口配置不再屏蔽阶段", () => {
  const t = custom();
  const hints = ["preparing", "running", "completed"].map(phase => ({
    id: phase, type: "info", field: "execution_phase", phases: [phase], version: 1, label: phase,
  }));
  t.components.push(...hints);
  expect(phaseComponents(t, false)).toEqual([t.components.find(c => c.type === "contact"), hints[0]]);
  expect(phaseComponents(t, true)).toEqual(t.components);
});

test("跟进控件须覆盖执行中，禁止阶段与仅目标客户叠加及信息值提交", () => {
  const t = custom();
  const hint = { id: "hint", field: "execution_phase", type: "info", label: "已完成", version: 1, phases: ["completed"] };
  t.components.push(hint);
  t.sidebarOrder.push(hint.id);
  const rejects = part => {
    const components = t.components.map(c => c.id === part.id ? part : c);
    expect(() => validateTemplate({ ...t, components }, false, true)).toThrow();
    expect(() => validateTemplateSnapshot({ ...t, components })).toThrow();
  };
  for (const phases of [[], ["running", "running"], ["unknown"]]) rejects({ ...hint, phases });
  for (const c of t.components.filter(c => c !== hint)) {
    if (c.type === "contact") {
      rejects({ ...c, phases: ["running"] });
      continue;
    }
    for (const phases of [["running"]]) {
      c.phases = phases;
      validateTemplate(t, false);
      expect(() => validateTemplate({ ...t, targetOnly: [c.id] }, false, true)).toThrow();
    }
    for (const phases of [["preparing", "running"], ["preparing"], ["completed"], ["running", "completed"], ["running", "preparing"]])
      rejects({ ...c, phases });
  }
  expect(() => validateTemplate({ ...t, targetOnly: ["hint"] }, false)).toThrow();
  const binding = defaultBindingTemplate();
  binding.components[0].phases = ["running"];
  expect(() => validateTemplate(binding, true)).toThrow();
  const chat = { name: "单聊", environment: "wecom", mainAction: { id: "26", version: 1 },
    components: [t.components[0], { id: "body", type: "text", label: "正文", version: 1, phases: ["running"] }] };
  expect(() => validateTemplate(chat, false)).toThrow();
  t.mainAction = null;
  for (const b of t.bindings) b.inputs = { notes: "hint.label" };
  expect(() => validateTemplateSnapshot(t)).toThrow();
  expect(() => mapFollowup({ notes: "hint.label" }, {}, true, t.components)).toThrow();
});

// TC-003
test("工作台独有信息只选执行中可存草稿，发布与执行必须有可见阶段", () => {
  const t = custom();
  const hint = { id: "hint", type: "info", field: "execution_phase", version: 1, label: "任务进度", phases: ["running"] };
  t.components.push(hint);
  t.workbenchOrder.push(hint.id);
  validateTemplate(t, false, true);
  expect(() => validateTemplate(t, false)).toThrow();
  expect(() => validateTemplateSnapshot(t)).toThrow();
  hint.phases = ["completed"];
  expect(() => validateTemplate(t, false)).toThrow();
  hint.phases = ["preparing", "running"];
  validateTemplate(t, false);
  delete hint.phases;
  validateTemplate(t, false, true);
  expect(() => validateTemplate(t, false)).toThrow();
  hint.field = "task_name";
  validateTemplate(t, false);
});

test("工作台和侧栏独立选择组件，绑定保留两个受控锚点", () => {
  const t = custom();
  validateTemplate(t, false);
  expect(orderedComponents(t, true).map(c => c.id)).toEqual(t.components.map(c => c.id));
  expect(orderedComponents(t, false)).toEqual([t.components[0]]);
  for (const order of [[], [...t.sidebarOrder, "ghost"], t.sidebarOrder.with(1, "ghost"), t.sidebarOrder.with(1, "reply")])
    expect(() => validateTemplate({ ...t, sidebarOrder: order }, false)).toThrow();
  const binding = defaultBindingTemplate();
  expect(() => validateTemplate({ ...binding, sidebarOrder: ["submit"] }, true)).toThrow();
  expect(() => validateTemplate({ ...t, components: t.components.map(c => ({...c, content:"x"})) }, false)).toThrow();
});

test.each([["reply.content","下周联系"], ["reply.label","快捷回复"], ["contact.label","打开会话"]])(
  "人工静态映射 %s 由固定快照解析，客户端覆盖无效",
  (notes, expected) => {
    const t = custom();
    const mapping = { notes };
    t.bindings.forEach(b => { b.inputs = mapping; });
    expect(() => validateTemplate(t, false)).toThrow();
    t.mainAction = null;
    expect(() => validateTemplate(t, false)).toThrow();
    validateTemplateSnapshot(t);
    expect(dynamicSources(mapping)).toEqual([]);
    const record = mapFollowup(mapping, {}, true, t.components);
    expect(record).toEqual({notes:expected, needsFollowUp:false});
    expect(formValues(mapping,record)).toEqual({});
    expect(() => mapFollowup(mapping, {reply:{value:"冒用"}}, true,t.components)).toThrow();
    for (const invalid of ["reply.value","contact.content","ghost.label","reply.label.foo","reply.__proto__"]) {
      mapping.notes = invalid;
      expect(() => validateTemplateSnapshot(t)).toThrow();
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
  const t = { ...template, mainAction:null, components:[template.components[0], submit],
    bindings:[{ ...template.bindings.at(-1), inputs:source }] };
  validateTemplateSnapshot(t);
  expect(mapFollowup(source, {}, true, t.components)).toEqual({ notes:submit.label, needsFollowUp:false });
});

test("仅跟进侧栏独有组件可按客户显示，齐备规则只指向映射按钮", () => {
  const t = custom();
  validateTemplate({ ...t, targetOnly: ["notes"], requireFilled: ["save", "submit"] }, false);
  for (const rule of [
    { targetOnly: ["contact"] }, { targetOnly: ["missing"] },
    { requireFilled: ["notes"] }, { requireFilled: ["missing"] },
    { requireFilled: ["save"], bindings: t.bindings.slice(1) },
  ]) expect(() => validateTemplate({ ...t, ...rule }, false, true)).toThrow();
  for (const rule of [{ targetOnly: [] }, { requireFilled: [] }])
    expect(() => validateTemplate({ ...defaultBindingTemplate(), ...rule }, true)).toThrow();
});

test("新任务拒绝无动作旧模板，未绑定终端仍用本人执行且不取设备包", async () => {
  const definition = { ...followupTemplate(), requireFilled: ["submit"] };
  const publication = { templateVersion: 1, manifestDigest: "a".repeat(64), definition };
  const assets = { resolveManual: async () => publication, resolve: vi.fn() };
  const actor = { tenantId: "10", userId: "11" };
  const select = executor => latestTemplate(assets, actor, "34", true, executor);
  await expect(select("manual")).resolves.toMatchObject({ mode: "manual", requireFilled: ["submit"] });
  definition.mainAction = null;
  for (const executor of ["manual", "select"])
    await expect(select(executor)).rejects.toMatchObject({ code: "INCOMPATIBLE" });
  expect(assets.resolve).not.toHaveBeenCalled();
});
function focusChat() {
  return {
    environment: "wecom", name: "单聊", mainAction: { id: "26", version: 1 },
    components: [
      { id: "who", type: "contact", version: 1, label: "打开" },
      { id: "body", type: "text", version: 1, label: "正文", source: "task.text" },
      { id: "fill", type: "button", version: 1, label: "填入", action: "fill", source: "body.content" },
    ],
    focusPages: [
      { id: "p1", componentIds: ["who"], advance: [{ componentId: "who", on: "success" }] },
      { id: "p2", componentIds: ["body", "fill"], advance: [] },
    ],
  };
}

test("焦点目录和单聊模板仅接受登记的事件、用途和正文来源", () => {
  validateTemplate(focusChat(), false);
  expect(catalog.focusEvents.map(e => e.on)).toEqual(["click", "success"]);
  expect(catalog.componentActions.find(c => c.action === "next").events).toEqual(["click"]);
  const t = focusChat();
  for (const source of ["who.content", "body.label", "body", "ghost.content", "task.url"]) {
    t.components[2].source = source;
    expect(() => validateTemplate(t, false)).toThrow();
  }
});

test("原始预置只在新任务解析时派生焦点页，手动与终端都保留原摘要", async () => {
  const templates = new Map();
  addTaskTemplates((id, _kind, _version, definition) => templates.set(id, definition));
  for (const id of ["25", "34"]) {
    const definition = templates.get(id);
    const original = structuredClone(definition);
    const focused = focusTemplate(id, definition);
    const form = id === "34";
    expect(focused.focusPages.map(p => p.componentIds)).toEqual(form
      ? [["contact"], ["notes", "follow", "save", "submit"], ["done"]]
      : [["who"], ["message", "body"]]);
    expect(focused.focusPages[0].advance).toEqual([{ componentId: form ? "contact" : "who", on: "success" }]);
    expect(focusTemplate(id, focused)).toBe(focused);
    const resolve = async () => ({ definition, templateVersion: 1, manifestDigest: "c".repeat(64),
      actionId: definition.mainAction.id, actionVersion: 1 });
    for (const mode of ["manual", "select"]) {
      const snapshot = await latestTemplate({ resolveManual: resolve, resolve }, {}, id, form, mode);
      expect(Check(form ? FollowupTemplate : Template, snapshot)).toBe(true);
      expect(snapshot).toMatchObject({ focusPages: focused.focusPages, manifestDigest: "c".repeat(64) });
      expect(snapshot.phaseRules).toBeUndefined();
      if (form) expect(snapshot.completion).toEqual({ button: "submit", receipt: "followup.submitted" });
    }
    expect(definition).toEqual(original);
    expect(focusTemplate(id, { ...definition, name: "自定义" }).focusPages).toBeUndefined();
    const updated = { ...definition, mainAction: { ...definition.mainAction, version: 2 } };
    expect(focusTemplate(id, updated)).toEqual({ ...focused, mainAction: updated.mainAction });
    expect(focusTemplate(id, { ...updated, mainAction: { id: "99", version: 2 } })).not.toHaveProperty("focusPages");
    const resolveUpdated = async () => ({ ...await resolve(), definition: updated, actionVersion: 2 });
    const snapshot = await latestTemplate({ resolveManual: resolveUpdated, resolve: resolveUpdated }, {}, id, form, "select");
    expect(snapshot).toMatchObject({ focusPages: focused.focusPages, actionVersion: 2 });
  }
  expect(() => validateTemplate({ ...defaultBindingTemplate(), focusPages: focusChat().focusPages }, true, true)).toThrow();
});

function focusForm() {
  const t = focusTemplate("34", followupTemplate());
  t.components.push({ id: "go", type: "button", action: "next", version: 1, label: "下一页" });
  const [open, edit, done] = t.focusPages;
  t.focusPages = [open, { ...edit, componentIds: ["notes", "follow", "save", "go"], advance: [
    { componentId: "save", on: "success" }, { componentId: "go", on: "click" },
  ] }, { id: "confirm", componentIds: ["submit"], advance: edit.advance }, done];
  return t;
}

test("页面独立排序，同页多触发和跨页输入可发布，空页或缺项只能保留草稿", () => {
  const t = focusForm();
  t.components.reverse();
  validateTemplate(t, false);
  expect(submission(t)).toEqual({ button: "submit", receipt: "followup.submitted" });
  t.focusPages.unshift({ id: "extra", componentIds: [], advance: [] });
  validateTemplate(t, false, true);
  expect(() => validateTemplate(t, false)).toThrow();
  t.focusPages.shift();
  t.bindings[0].inputs.notes = "";
  validateTemplate(t, false, true);
  expect(() => validateTemplate(t, false)).toThrow();
});

test("发布和执行拒绝跨页重复、前进越界、回读后页、混用布局和不匹配的动作", () => {
  for (const change of [
    t => t.components.find(c => c.id === "notes").required = false,
    t => t.components.find(c => c.id === "go").action = "reset",
    t => t.focusPages[1].id = "p1",
    t => t.focusPages[1].componentIds.push("contact"),
    t => t.focusPages[1].componentIds.pop(),
    t => t.focusPages[1].componentIds[0] = "deleted",
    t => t.focusPages[0].advance.length = 0,
    t => t.focusPages.at(-1).advance.push({ componentId: "done", on: "click" }),
    t => t.focusPages[1].advance[1].on = "success",
    t => t.focusPages[1].advance.pop(),
    t => t.focusPages[1].advance.push({ componentId: "save", on: "click" }),
    t => t.focusPages[1].advance[0].componentId = "contact",
    t => t.focusPages[1].advance[0].componentId = "notes",
    t => t.focusPages[2].componentIds.push(t.focusPages[1].componentIds.shift()),
    t => t.focusPages[2].componentIds.push(t.focusPages[1].componentIds.splice(1, 1)[0]),
    t => t.phaseRules = defaultPhaseRules(t),
    t => t.workbenchOrder = ["contact"],
    t => t.targetOnly = ["save"],
    t => t.components[1].phases = ["running"],
    t => t.components[1].source = "task.text",
    t => t.bindings[1].operation.id = "mint.followup.save",
  ]) {
    const t = focusForm();
    change(t);
    expect(() => validateTemplate(t, false), change.toString()).toThrow();
    expect(() => validateTemplateSnapshot(t), change.toString()).toThrow();
  }
});

test("跟进填入只可取本页或前页的固定文本，展示本身不触发操作", () => {
  const t = focusForm();
  const text = { id: "phrase", type: "text", label: "问候", content: "您好", version: 1 };
  const fill = { id: "fill", type: "button", action: "fill", label: "填入聊天框", version: 1, source: "phrase.content" };
  t.components.push(text, fill);
  t.focusPages[1].componentIds.push(text.id);
  t.focusPages[2].componentIds.push(fill.id);
  validateTemplate(t, false);
  fill.source = "task.text";
  expect(() => validateTemplate(t, false)).toThrow();
  fill.source = "phrase.content";
  t.focusPages[3].componentIds.push(t.focusPages[1].componentIds.pop());
  expect(() => validateTemplate(t, false)).toThrow();
});

test("不能通过其他触发跳过单聊开聊、填入或跟进提交", () => {
  for (const [t, index] of [[focusChat(), 0], [focusChat(), 1], [focusForm(), 2]]) {
    const page = t.focusPages[index];
    if (!page.advance.length) {
      t.components.push({ id: "end", type: "info", field: "customer", label: "客户", version: 1 });
      t.focusPages.push({ id: "end", componentIds: ["end"], advance: [] });
      page.advance.push({ componentId: "fill", on: "click" });
    }
    validateTemplate(t, false);
    t.components.push({ id: "skip", type: "button", action: "next", label: "跳过", version: 1 });
    page.componentIds.push("skip");
    page.advance.push({ componentId: "skip", on: "click" });
    validateTemplate(t, false, true);
    expect(() => validateTemplate(t, false)).toThrow();
    expect(() => validateTemplateSnapshot(t)).toThrow();
  }
  const shared = focusChat();
  const [start, end] = shared.focusPages;
  start.componentIds.push("fill");
  end.componentIds = ["body"];
  shared.components.at(-1).source = "task.text";
  expect(() => validateTemplate(shared, false)).toThrow();
  start.advance = [{ componentId: "fill", on: "success" }];
  validateTemplate(shared, false);
});

test("仅成功前进的保存回传后页需要的动态来源，既有值必须原样匹配", () => {
  const t = focusForm();
  const [save, submit] = t.bindings;
  const input = { notes: { value: " 原值 " }, follow: { checked: false } };
  const frozen = { "notes.value": " 原值 ", "follow.checked": false };
  expect(focusSources(t, save, input)).toEqual(save.inputs);
  t.focusPages[1].advance[0].on = "click";
  expect(focusSources(t, save, input)).toBeUndefined();
  expect(focusSources(t, submit, input, frozen)).toBeUndefined();
  for (const invalid of [undefined, {}, { ...frozen, "notes.value": "原值" }, { ...frozen, "follow.checked": true }])
    expect(() => focusSources(t, submit, input, invalid)).toThrow();
});

test("页面路径需要额外导航或跨页输入时可以人工执行，创建和刷新自动任务均拒绝", async () => {
  const chat = focusChat();
  chat.components.push({ id: "next", type: "button", action: "next", version: 1, label: "继续" });
  chat.focusPages.splice(1, 0, { id: "extra", componentIds: ["next"], advance: [{ componentId: "next", on: "click" }] });
  for (const definition of [focusForm(), chat]) {
    const resolve = async () => ({ definition, templateVersion: 1, manifestDigest: "a".repeat(64),
      actionId: definition.mainAction.id, actionVersion: 1 });
    const sign = vi.fn(resolve);
    const select = mode => latestTemplate({ resolveManual: resolve, resolve: sign }, {}, "99", !!definition.purpose, mode);
    await expect(select("manual")).resolves.toMatchObject({ focusPages: definition.focusPages });
    await expect(select("select")).rejects.toMatchObject({ code: "INCOMPATIBLE" });
    expect(sign).not.toHaveBeenCalled();
    const beforeUpdate = definition.purpose ? focusTemplate("34", followupTemplate()) : focusChat();
    const resolveManual = async () => ({ ...await resolve(), definition: beforeUpdate });
    await expect(latestTemplate({ resolveManual, resolve: sign }, {}, "99", !!definition.purpose, "select"))
      .rejects.toMatchObject({ code: "INCOMPATIBLE" });
    expect(sign).toHaveBeenCalledTimes(1);
  }
});
