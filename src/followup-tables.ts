import { mysqlTable, bigint, varchar, json, boolean, int } from "drizzle-orm/mysql-core";
import type { SecretRecord } from "../domain/wecom.js";
const key = (s: string) => bigint(s, { mode: "bigint" }).notNull();
export const tasks = mysqlTable("mint_tasks", {
  taskId: key("task_id").primaryKey(),
  tenantId: key("tenant_id"),
  ownerId: key("owner_id"),
  requestId: varchar("request_id", { length: 64 }).notNull(),
  requestDigest: varchar("request_digest", { length: 64 }).notNull(),
  createdAt: key("created_at"),
});
export const todos = mysqlTable("mint_account_todos", {
  todoId: key("todo_id").primaryKey(),
  taskId: key("task_id"),
  accountId: key("account_id"),
  snapshot: json("snapshot").$type<SecretRecord>().notNull(),
  registeredAt: key("registered_at"),
});
export const lines = mysqlTable("mint_targets", {
  lineId: key("line_id").primaryKey(),
  todoId: key("todo_id"),
  executionId: bigint("execution_id", { mode: "bigint" }),
  completed: boolean("completed").notNull(),
  sendStatus: varchar("send_status", { length: 16 }).notNull(),
  handoffVersion: int("handoff_version").notNull(),
  sendVersion: int("send_version").notNull(),
});

const time = (name: string) => bigint(name, { mode: "bigint" });
export const policies = mysqlTable("mint_followup_tasks", {
  taskId: key("task_id").primaryKey(),
  tenantId: key("tenant_id"),
  ownerId: key("owner_id"),
  todoId: key("todo_id"),
  expiresAt: time("expires_at"),
  revision: int("revision").notNull(),
  targetCount: int("target_count").notNull(),
  submittedCount: int("submitted_count").notNull(),
  finished: boolean("finished").notNull(),
  stopReason: varchar("stop_reason", { length: 16, enum: ["cancelled", "expired"] }),
  stoppedAt: time("stopped_at"),
  cancelledBy: time("cancelled_by"),
  stopPending: boolean("stop_pending").notNull(),
  retryAt: key("retry_at"),
});
export const entries = mysqlTable("mint_customer_followups", {
  lineId: key("target_line_id").primaryKey(),
  tenantId: key("tenant_id"),
  todoId: key("todo_id"),
  accountId: key("account_id"),
  authorId: key("author_id"),
  revision: int("revision").notNull(),
  fields: json("protected_fields").$type<SecretRecord>().notNull(),
  updatedAt: key("updated_at"),
  submittedAt: time("submitted_at"),
});
export const receipts = mysqlTable("mint_followup_receipts", {
  receiptId: key("receipt_id").primaryKey(),
  tenantId: key("tenant_id"),
  invocationId: varchar("invocation_id", { length: 36 }).notNull(),
  requestDigest: varchar("request_digest", { length: 64 }).notNull(),
  todoId: key("todo_id"),
  lineId: key("target_line_id"),
  executionId: key("execution_id"),
  attemptId: key("attempt_id"),
  operationId: varchar("operation_id", { length: 32 }).notNull(),
  operationVersion: int("operation_version").notNull(),
  recordRevision: int("record_revision").notNull(),
  receipt: varchar("receipt", {
    length: 32,
    enum: ["followup.saved", "followup.submitted", "rejected"],
  }).notNull(),
  occurredAt: key("occurred_at"),
  pending: boolean("pending").notNull(),
  retryAt: key("retry_at"),
});
