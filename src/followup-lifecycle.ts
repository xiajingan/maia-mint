import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import { MudError } from "../domain/errors.js";
import type { ManagementDeps } from "./execution-management.js";
import { entries, policies, receipts } from "./followup-tables.js";
import { Check } from "typebox/value";
import { Accepted } from "./followup-contracts.js";

export type Tx = Parameters<Parameters<ManagementDeps["db"]["transaction"]>[0]>[0];
export type Policy = typeof policies.$inferSelect;
export type Receipt = typeof receipts.$inferSelect;
type Cancellation = { revision: number; draftCount: number };
export const due = (row: Pick<Policy, "finished" | "expiresAt">) =>
  !row.finished && row.expiresAt !== null && row.expiresAt <= BigInt(Date.now());
const drafts = (row: Policy) =>
  and(eq(entries.tenantId, row.tenantId), eq(entries.todoId, row.todoId), isNull(entries.submittedAt));

// 所有保存、提交、核对与停止先锁同一待办，在锁内重新取时。到期先于同一时刻的取消。
export async function lockTask(tx: Tx, todoId: bigint, cancel?: Cancellation): Promise<Policy> {
  const [row] = await tx.select().from(policies).where(eq(policies.todoId, todoId)).for("update");
  if (!row) throw new MudError("NOT_FOUND");
  if (row.finished || (!cancel && !due(row))) return row;
  const count = cancel
    ? (await tx.select({ id: entries.lineId }).from(entries).where(drafts(row)).for("update")).length
    : 0;
  const now = BigInt(Date.now());
  const expired = row.expiresAt !== null && row.expiresAt <= now;
  if (!expired && (!cancel || cancel.revision !== row.revision || cancel.draftCount !== count))
    throw new MudError("CONFLICT");
  const patch = {
    finished: true,
    stopReason: expired ? ("expired" as const) : ("cancelled" as const),
    stoppedAt: expired ? row.expiresAt : now,
    cancelledBy: expired ? null : row.ownerId,
    stopPending: true,
    revision: row.revision + 1,
  };
  await tx.delete(entries).where(drafts(row));
  await tx.update(policies).set(patch).where(eq(policies.taskId, row.taskId));
  return { ...row, ...patch };
}
export function settlement(row: Receipt) {
  return {
    tenantId: String(row.tenantId),
    invocationId: row.invocationId,
    requestDigest: row.requestDigest,
    receipt: row.receipt,
  };
}
export function createLifecycle(
  { db, stem }: ManagementDeps,
  receiptBody: (row: Receipt) => Promise<ReturnType<typeof settlement>>,
) {
  async function deliver(row: Receipt | Policy) {
    const receipt = "receiptId" in row;
    if (receipt ? !row.pending : !row.stopPending) return true;
    let accepted = false;
    try {
      const response = receipt
        ? await stem.executions("settle", await receiptBody(row))
        : await stem.executions("stop", {
            tenantId: String(row.tenantId),
            todoId: String(row.todoId),
            reason: row.stopReason,
          });
      accepted = Check(Accepted, response);
    } catch {
      // 只补发同一回执或停止事实，绝不重放表单。失败项后移，避免阻塞其他待办。
      accepted = false;
    }
    const retryAt = accepted ? 0n : BigInt(Date.now() + 15000);
    await db.transaction(async (tx) => {
      if (receipt)
        await tx
          .update(receipts)
          .set({ pending: !accepted, retryAt })
          .where(and(eq(receipts.receiptId, row.receiptId), eq(receipts.pending, true)));
      else
        await tx
          .update(policies)
          .set({ stopPending: !accepted, retryAt })
          .where(and(eq(policies.taskId, row.taskId), eq(policies.stopPending, true)));
    });
    return accepted;
  }
  async function statuses(todoIds: bigint[]) {
    const states = new Map<bigint, Policy & { pending: boolean }>();
    if (!todoIds.length) return states;
    const rows = await db.select().from(policies).where(inArray(policies.todoId, todoIds));
    if (!rows.length) return states;
    const pending = await db
      .select({ id: receipts.todoId })
      .from(receipts)
      .where(and(inArray(receipts.todoId, todoIds), eq(receipts.pending, true)))
      .groupBy(receipts.todoId);
    for (const row of rows) {
      const state = due(row) ? await db.transaction((tx) => lockTask(tx, row.todoId)) : row;
      states.set(row.todoId, {
        ...state,
        pending: state.stopPending || pending.some((x) => x.id === row.todoId),
      });
    }
    return states;
  }
  async function preview(todoId: bigint) {
    const impact = await db.transaction(async (tx) => {
      const row = await lockTask(tx, todoId);
      if (row.finished) return null;
      const list = await tx.select({ id: entries.lineId }).from(entries).where(drafts(row)).for("update");
      return { draftCount: list.length, revision: row.revision };
    });
    if (!impact) throw new MudError("CONFLICT");
    return impact;
  }
  async function cancel(todoId: bigint, input: Cancellation) {
    const row = await db.transaction((tx) => lockTask(tx, todoId, input));
    if (!row.stopReason) throw new MudError("CONFLICT");
    if (row.stopPending) await deliver(row);
    return { status: row.stopReason };
  }
  async function expire() {
    const now = BigInt(Date.now());
    const dueTasks = await db
      .select({ id: policies.todoId })
      .from(policies)
      .where(and(eq(policies.finished, false), lte(policies.expiresAt, now)))
      .orderBy(policies.expiresAt, policies.taskId)
      .limit(32);
    for (const row of dueTasks) await db.transaction((tx) => lockTask(tx, row.id));
  }
  async function resend() {
    const now = BigInt(Date.now());
    const stops = await db
      .select()
      .from(policies)
      .where(and(eq(policies.stopPending, true), lte(policies.retryAt, now)))
      .orderBy(policies.retryAt, policies.taskId)
      .limit(16);
    const queue = await db
      .select()
      .from(receipts)
      .where(and(eq(receipts.pending, true), lte(receipts.retryAt, now)))
      .orderBy(receipts.retryAt, receipts.receiptId)
      .limit(16);
    const work = [...stops, ...queue];
    for (let i = 0; i < work.length; i += 4) await Promise.all(work.slice(i, i + 4).map(deliver));
  }
  // 分发故障不会推迟下一轮截止扫描。并发定时器复用正在进行的补发。
  let sending: Promise<void> | undefined;
  async function recover() {
    await expire();
    if (!sending)
      sending = resend().finally(() => {
        sending = undefined;
      });
    await sending;
  }
  return { deliver, statuses, preview, cancel, recover };
}
