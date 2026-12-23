import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { Redis } from "ioredis";
import { SecretRecordSchema } from "../domain/wecom.js";
import { MudError } from "../domain/errors.js";
import type { createInstallRecords } from "../application/wecom-install-records.js";
import { IdSchema } from "../contracts/ids.js";
import { ChatHandoffInputSchema, HandoffCodeSchema } from "../contracts/fixed-chat-handoff.js";
import { createActiveTodos, maximumLeaseLifetime, type Dispatch } from "./active.js";

const strict = { additionalProperties: false };
const dispatchSchema = Type.Object(
  {
    ...Type.Omit(ChatHandoffInputSchema, ["step"]).properties,
    taskId: IdSchema,
    todoId: IdSchema,
    text: Type.String({ minLength: 1, maxLength: 1000 }),
    type: Type.Union([Type.Literal("fixed_test_send"), Type.Literal("send_message")]),
    version: Type.Union([Type.Literal(1), Type.Literal(2)]),
    stage: Type.Union([Type.Literal("preparing"), Type.Literal("running"), Type.Literal("closed")]),
  },
  strict,
);
export const EventSchema = Type.Object({ dispatch: dispatchSchema, code: HandoffCodeSchema }, strict);
export type MintEvent = Static<typeof EventSchema>;
const purpose = "mint:active-todo";
const swapScript = `
local current = redis.call('GET',KEYS[1])
if (current or '') ~= ARGV[1] then return 0 end
redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3])
return 1
`;
export function redisActiveTodos(redis: Redis, prefix: string, records: ReturnType<typeof createInstallRecords>) {
  return createActiveTodos({
    async get(key) {
      return (await redis.get(prefix + key)) ?? undefined;
    },
    async swap(key, previous, next, ttl) {
      return (await redis.eval(swapScript, 1, prefix + key, previous ?? "", next, ttl)) === 1;
    },
    async seal(value) {
      return JSON.stringify(await records.seal(purpose, value, Date.now() + maximumLeaseLifetime + 5_000));
    },
    async open(value) {
      const raw: unknown = JSON.parse(value);
      if (!Check(SecretRecordSchema, raw)) throw new MudError("UNAVAILABLE");
      return records.openRecord<Dispatch>(raw, purpose, dispatchSchema);
    },
  });
}
