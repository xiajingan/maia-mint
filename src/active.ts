import { createHash } from "node:crypto";

export type AccountScope = {
  tenantId: string;
  accountId: string;
  instanceId: string;
  terminalId: string;
  bindingVersion: number;
};
export type Dispatch = AccountScope & {
  executionId: string;
  todoId: string;
  taskId: string;
  targetId: string;
  recipientRef: string;
  text: string;
  expiresAt: number;
  version: 1 | 2;
  stage: "preparing" | "running" | "closed";
  type: "fixed_test_send" | "send_message";
};
export type ActiveStore = {
  get(key: string): Promise<string | undefined>;
  swap(key: string, previous: string | undefined, next: string, ttl: number): Promise<boolean>;
  seal(value: Dispatch): Promise<string>;
  open(value: string): Promise<Dispatch>;
};
// Fixed-width binding (10), execution (19), separators (2), phase (1), then SHA-256 (64).
const positionLength = 32,
  headerLength = positionLength + 64;
export const maximumLeaseLifetime = 150_000;
const phase = { preparing: 1, running: 2, closed: 3 };
const key = (s: AccountScope) => "mint:active:" + s.tenantId + ":" + s.accountId;
// Decimal identifiers must never pass through JS number, even in a cache script.
function position(e: Dispatch) {
  return [String(e.bindingVersion).padStart(10, "0"), e.executionId.padStart(19, "0"), phase[e.stage]].join("/");
}
function identity(e: Dispatch) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        e.tenantId,
        e.accountId,
        e.bindingVersion,
        e.instanceId,
        e.terminalId,
        e.executionId,
        e.todoId,
        e.taskId,
        e.targetId,
        e.recipientRef,
        e.text,
        e.type,
        e.version,
        e.expiresAt,
      ]),
    )
    .digest("hex");
}
export function createActiveTodos(store: ActiveStore, clock = Date.now) {
  return {
    async sync(e: Dispatch) {
      const k = key(e),
        mark = position(e),
        digest = identity(e);
      const remaining = e.expiresAt - clock();
      if (remaining <= 0 || remaining > maximumLeaseLifetime) return false;
      const sealed = e.stage === "closed" ? "" : await store.seal(e);
      for (let attempt = 0; attempt < 5; attempt++) {
        const previous = await store.get(k);
        if (previous) {
          const prior = previous.slice(0, positionLength);
          if (prior > mark) return false;
          if (prior.slice(0, -1) === mark.slice(0, -1)) {
            if (previous.slice(positionLength, headerLength) !== digest) return false;
            if (prior === mark) return e.expiresAt > clock();
          }
        }
        if (e.expiresAt <= clock()) return false;
        if (await store.swap(k, previous, mark + digest + sealed, maximumLeaseLifetime))
          return e.expiresAt > clock();
      }
      return false;
    },
    async current(scope: AccountScope) {
      const raw = await store.get(key(scope));
      const idle = { currentTask: null };
      if (!raw || raw.length <= headerLength) return idle;
      const e = await store.open(raw.slice(headerLength));
      if (
        e.stage === "closed" ||
        e.expiresAt <= clock() ||
        position(e) + identity(e) !== raw.slice(0, headerLength) ||
        e.tenantId !== scope.tenantId ||
        e.accountId !== scope.accountId ||
        e.instanceId !== scope.instanceId ||
        e.terminalId !== scope.terminalId ||
        e.bindingVersion !== scope.bindingVersion
      )
        return idle;
      const { taskId, executionId, stage, text, type, targetId, recipientRef } = e;
      const fixed = type === "fixed_test_send";
      return {
        currentTask: {
          taskId,
          executionId,
          stage,
          text,
          type,
          targetId,
          recipientRef,
          name: fixed ? "固定测试发送" : "发送文本消息",
          recipient: fixed ? "企鹅" : "会话联系人",
          action: { type: "wecom.send_message" as const, version: e.version },
        },
      };
    },
  };
}
export type ActiveTodos = ReturnType<typeof createActiveTodos>;
