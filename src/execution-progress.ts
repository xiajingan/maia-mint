import { Type, type Static } from "typebox";
import { and, eq } from "drizzle-orm";
import { bigint, int, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { IdSchema as id } from "../contracts/ids.js";
import { MudError } from "../domain/errors.js";
import { policies } from "./followup-tables.js";
import type { Policy, Tx } from "./followup-lifecycle.js";

export const ProgressReason = Type.Union([
  Type.Literal("preparation_failed"),
  Type.Literal("before_steps"),
  Type.Literal("before_submit"),
  Type.Literal("rejected"),
  Type.Literal("unconfirmed"),
]);

const base = {
  eventId: Type.String({ minLength: 1, maxLength: 64 }),
  tenantId: id,
  taskId: id,
  todoId: id,
  targetLineId: id,
  executionId: id,
  version: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  occurredAt: Type.String({ format: "date-time" }),
};
const strict = { additionalProperties: false };
const progress = Type.Object(
  {
    ...base,
    attemptId: id,
    fact: Type.Literal("progress"),
    status: Type.Union([
      Type.Literal("running"),
      Type.Literal("review"),
      Type.Literal("failed"),
      Type.Literal("queued"),
    ]),
    reason: Type.Optional(ProgressReason),
  },
  strict,
);
type ProgressEvent = Static<typeof progress>;
export const ExecutionEvent = Type.Union([
  progress,
  Type.Object(
    {
      ...base,
      attemptId: id,
      fact: Type.Union([Type.Literal("handoff"), Type.Literal("send")]),
      status: Type.Union([
        Type.Literal("completed"),
        Type.Literal("failed"),
        Type.Literal("sent"),
        Type.Literal("not_sent"),
        Type.Literal("unknown"),
      ]),
    },
    strict,
  ),
  Type.Object(
    {
      ...base,
      attemptId: Type.Optional(id),
      fact: Type.Literal("followup"),
      status: Type.Union([Type.Literal("completed"), Type.Literal("expired"), Type.Literal("cancelled")]),
    },
    strict,
  ),
]);

const key = (name: string) => bigint(name, { mode: "bigint" }).notNull();
export const progressRows = mysqlTable("mint_execution_progress", {
  lineId: key("target_line_id").primaryKey(),
  tenantId: key("tenant_id"),
  todoId: key("todo_id"),
  executionId: key("execution_id"),
  attemptId: key("attempt_id"),
  revision: int("revision").notNull(),
  status: varchar("status", { length: 16 }).$type<ProgressEvent["status"]>().notNull(),
  reason: varchar("reason", { length: 32 }).$type<Static<typeof ProgressReason>>(),
});

export async function failedTargets(tx: Tx, policy: Policy) {
  return tx
    .select({ lineId: progressRows.lineId })
    .from(progressRows)
    .where(
      and(
        eq(progressRows.tenantId, policy.tenantId),
        eq(progressRows.todoId, policy.todoId),
        eq(progressRows.status, "failed"),
      ),
    )
    .for("update");
}

// The parent transaction locks the policy before the target. Registration and
// authorization have already matched the task, tenant, line and execution.
export async function recordProgress(tx: Tx, e: ProgressEvent, policy?: Policy) {
  // Late delivery can refine a stopped target, never reopen the Todo. At the
  // exact cutoff the stop wins, as it does in the submission transaction.
  if (policy?.finished) {
    const occurredAt = Date.parse(e.occurredAt);
    if (
      !policy.stopReason ||
      policy.stoppedAt === null ||
      e.status !== "failed" ||
      !Number.isFinite(occurredAt) ||
      BigInt(occurredAt) >= policy.stoppedAt
    ) return;
  }
  const lineId = BigInt(e.targetLineId);
  const [prior] = await tx.select().from(progressRows).where(eq(progressRows.lineId, lineId)).for("update");
  const row = {
    lineId,
    tenantId: BigInt(e.tenantId),
    todoId: BigInt(e.todoId),
    executionId: BigInt(e.executionId),
    attemptId: BigInt(e.attemptId),
    revision: e.version,
    status: e.status,
    reason: e.reason ?? null,
  };
  if (prior) {
    if (
      prior.tenantId !== row.tenantId ||
      prior.todoId !== row.todoId ||
      prior.executionId !== row.executionId
    )
      throw new MudError("CONFLICT");
    if (
      prior.revision === row.revision &&
      (prior.status !== row.status || prior.reason !== row.reason || prior.attemptId !== row.attemptId)
    )
      throw new MudError("CONFLICT");
    if (prior.revision >= row.revision || prior.status === "failed") return;
  }
  if (prior) await tx.update(progressRows).set(row).where(eq(progressRows.lineId, lineId));
  else await tx.insert(progressRows).values(row);
  if (policy && !policy.finished && row.status === "failed") {
    const failed = await failedTargets(tx, policy);
    await tx
      .update(policies)
      .set({
        revision: policy.revision + 1,
        finished: failed.length + policy.submittedCount === policy.targetCount,
      })
      .where(eq(policies.taskId, policy.taskId));
  }
}

export function summarize(items: { status: string }[], stop?: Policy["stopReason"]) {
  const count = (status: string) => items.filter((item) => item.status === status).length;
  const completedCount = count("completed"),
    failedCount = count("failed"),
    reviewCount = count("review");
  function status() {
    if (stop) return completedCount ? "partial_success" : stop === "expired" ? "failed" : "cancelled";
    if (reviewCount) return "needs_attention";
    if (completedCount === items.length) return "completed";
    if (completedCount + failedCount === items.length) return completedCount ? "partial_success" : "failed";
    return completedCount || failedCount || count("running") ? "running" : "not_started";
  }
  return { completedCount, failedCount, reviewCount, status: status() };
}
