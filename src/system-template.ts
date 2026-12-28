import { mysqlTable, bigint, int, primaryKey } from "drizzle-orm/mysql-core";
import { eq, and, sql } from "drizzle-orm";
import type { SqlTransaction } from "../infrastructure/database/wecom-repositories/shared.js";
import type { Subject } from "../contracts/index.js";
import { MudError } from "../domain/errors.js";
const id = (key: string) => bigint(key, { mode: "bigint" }).notNull();
const pins = mysqlTable(
  "mint_system_template_pins",
  {
    tenantId: id("tenant_id"),
    operationId: id("operation_id"),
    subjectId: id("subject_id"),
    templateVersion: int("template_version").notNull(),
    actionVersion: int("action_version").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.operationId] })],
);
export async function bindingPin(
  tx: SqlTransaction,
  actor: Subject,
  operationId: string,
  proposed?: { templateVersion: number; actionVersion: number },
) {
  const key = {
    tenantId: BigInt(actor.tenantId),
    operationId: BigInt(operationId),
  };
  if (proposed)
    await tx
      .insert(pins)
      .values({ ...key, subjectId: BigInt(actor.userId), ...proposed })
      .onDuplicateKeyUpdate({
        set: { templateVersion: sql`${pins.templateVersion}` },
      });
  const [pin] = await tx
    .select()
    .from(pins)
    .where(
      and(
        eq(pins.tenantId, key.tenantId),
        eq(pins.operationId, key.operationId),
      ),
    );
  if (pin && pin.subjectId !== BigInt(actor.userId))
    throw new MudError("FORBIDDEN");
  return pin;
}
