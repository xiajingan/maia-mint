import { test } from "vitest";
import assert from "node:assert/strict";
import { createActiveTodos } from "../src/mint/active.js";

const scope = { tenantId: "11", accountId: "22", terminalId: "33", instanceId: "44", bindingVersion: 2 };
const event = (number, stage = "preparing") => ({
  ...scope,
  executionId: String(number),
  todoId: String(number + 10),
  taskId: String(number + 20),
  stage,
  targetId: String(number + 30),
  text: "新春快乐",
  recipientRef: "customer" + number,
  version: 2,
  type: "send_message",
  expiresAt: 31000,
});
function fixture() {
  let now = 1000;
  const slots = new Map();
  const api = createActiveTodos(
    {
      async get(k) {
        return slots.get(k);
      },
      async swap(k, before, next) {
        if (slots.get(k) !== before) return false;
        slots.set(k, next);
        return true;
      },
      async seal(v) {
        return JSON.stringify(v);
      },
      async open(v) {
        return JSON.parse(v);
      },
    },
    () => now,
  );
  return {
    ...api,
    expire() {
      now = 31000;
    },
  };
}
test("TC-001 张三的 A/B/C/D 依次活跃，迟到的开聊、完成与重复事件不会串单", async () => {
  const api = fixture();
  for (let id = 8; id <= 11; id++) {
    const value = event(id);
    assert.equal(await api.sync(value), true);
    assert.equal(await api.sync(value), true);
    await api.sync(event(id - 1, "closed"));
    assert.equal((await api.current(scope)).currentTask.recipientRef, "customer" + id);
    assert.equal(await api.sync({ ...value, text: "篡改" }), false);
    assert.equal(await api.sync(event(id, "running")), true);
    assert.equal(await api.sync(value), false);
    assert.equal((await api.current(scope)).currentTask.stage, "running");
    assert.equal(await api.sync(event(id, "closed")), true);
    assert.equal(await api.sync(value), false);
    assert.equal((await api.current(scope)).currentTask, null);
  }
});
test("TC-001 账号、租户、终端、绑定与租约相互隔离，并发写只保留最新执行", async () => {
  const api = fixture();
  await Promise.all([api.sync(event(11)), api.sync(event(9))]);
  assert.equal((await api.current(scope)).currentTask.executionId, "11");
  for (const field of Object.keys(scope)) {
    assert.equal((await api.current({ ...scope, [field]: 99 })).currentTask, null);
  }
  api.expire();
  assert.equal((await api.current(scope)).currentTask, null);
  assert.equal(await api.sync(event(20)), false);
});

test("TC-001 重领查询期间过期不能确认派发", async () => {
  let now = 1000;
  let slot;
  let expireOnRead = false;
  const active = createActiveTodos(
    {
      async get() {
        if (expireOnRead) now = 31000;
        return slot;
      },
      async swap(_key, _before, next) {
        slot = next;
        return true;
      },
      async seal(value) {
        return JSON.stringify(value);
      },
      async open(raw) {
        return JSON.parse(raw);
      },
    },
    () => now,
  );

  assert.equal(await active.sync(event(11)), true);
  expireOnRead = true;
  assert.equal(await active.sync(event(11)), false);
  assert.equal((await active.current(scope)).currentTask, null);
});
