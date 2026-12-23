import type { FixedTaskClient } from "../contracts/fixed-task-authority.js";
import type { ActiveTodos } from "./active.js";
import { maximumLeaseLifetime } from "./active.js";
import { randomBytes } from "node:crypto";
import { Type, type Static } from "typebox";
import {
  ChatHandoffInputSchema,
  HandoffCodeSchema,
  type ChatHandoffCommand,
  type ChatHandoffInput,
} from "../contracts/fixed-chat-handoff.js";
import { MudError } from "../domain/errors.js";
import type { WorkbenchAccountProofStore } from "../application/wecom-account.js";
import { digest, type createInstallRecords } from "../application/wecom-install-records.js";

const offerPurpose = "wecom:fixed_chat_offer";
const openedPurpose = "wecom:fixed_chat_opened";
const launchPurpose = "wecom:fixed_chat_launch";
const executionPurpose = "wecom:fixed_chat_execution";
const offerLifetime = 45_000;
// One observation spans the common race with the browser callback. Bound both
// elapsed time and reads; longer waits remain the signed Action's retry policy.
const launchWindow = 1_250;
const observeWindow = 3_000;
const observeInterval = 250;

const offerSchema = Type.Object(
  {
    target: ChatHandoffInputSchema,
    expiresAt: Type.Integer(),
  },
  { additionalProperties: false },
);
type Offer = Static<typeof offerSchema>;
const executionSchema = Type.Object({ code: HandoffCodeSchema }, { additionalProperties: false });
const receiptSchema = Type.Object(
  {
    browserDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    receiptDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    target: ChatHandoffInputSchema,
  },
  { additionalProperties: false },
);
type LaunchReceipt = Static<typeof receiptSchema>;

function sameTarget(left: ChatHandoffInput, right: ChatHandoffInput) {
  return Object.keys(ChatHandoffInputSchema.properties).every((key) => {
    const field = key as keyof ChatHandoffInput;
    return left[field] === right[field];
  });
}

export function pageCompletion(active: ActiveTodos, client: Pick<FixedTaskClient, "completePage">) {
  return async (target: ChatHandoffInput) => {
    const { currentTask } = await active.current(target);
    const { tenantId, terminalId, accountId, bindingVersion, executionId } = target;
    if (!currentTask || currentTask.stage !== "running" || currentTask.executionId !== executionId ||
        currentTask.targetId !== target.targetId || currentTask.recipientRef !== target.recipientRef)
      throw new MudError("CONFLICT");
    if (!client.completePage) throw new MudError("UNAVAILABLE");
    await client.completePage({ tenantId, terminalId, accountId, bindingVersion, executionId, taskId: currentTask.taskId });
  };
}

export function createFixedChatHandoff(
  proofs: WorkbenchAccountProofStore,
  records: Pick<ReturnType<typeof createInstallRecords>, "seal" | "openRecord">,
  isExternalCustomer: (target: ChatHandoffInput) => Promise<boolean>,
  now = Date.now,
  completePage?: (target: ChatHandoffInput) => Promise<void>,
) {
  const key = (purpose: string, code: string) => digest(`${purpose}:${code}`);
  const executionKey = (id: string, step?: "sidebar_draft") => (step ? `${id}:${step}` : id);
  async function read<T>(purpose: string, code: string, schema: object) {
    const result = await proofs.read(key(purpose, code));
    return result && result.expiresAt > now() ? records.openRecord<T>(result, purpose, schema) : undefined;
  }
  async function save(purpose: string, code: string, value: unknown, expiresAt: number) {
    const record = await records.seal(purpose, value, expiresAt);
    const ttl = expiresAt - now();
    if (ttl <= 0 || ttl > maximumLeaseLifetime) throw new MudError("FORBIDDEN");
    await proofs.save(key(purpose, code), record, ttl);
  }
  const storedOffer = (code: string) => read<Offer>(offerPurpose, code, offerSchema);
  const indexed = (id: string, step?: "sidebar_draft") =>
    read<{ code: string }>(executionPurpose, executionKey(id, step), executionSchema);
  async function find(code: string) {
    const offer = await storedOffer(code);
    if (!offer || offer.expiresAt <= now()) return undefined;
    return (await indexed(offer.target.executionId, offer.target.step))?.code === code ? offer : undefined;
  }

  return {
    async device(command: ChatHandoffCommand, source?: "dispatch") {
      const { phase, code, target } = command;
      // An internal chat ends at open_chat. Never issue a draft lease the sidebar cannot verify.
      if (phase === "prepare" && target.step === "sidebar_draft" && !(await isExternalCustomer(target)))
        throw new MudError("FORBIDDEN");
      let saved = await storedOffer(code);
      if (!saved && phase === "prepare") {
        try {
          const expiresAt =
            source === "dispatch" ? target.expiresAt : Math.min(now() + offerLifetime, target.expiresAt);
          const offer = { target, expiresAt };
          await save(offerPurpose, code, offer, target.expiresAt);
          saved = offer;
        } catch (error) {
          // Recover duplicate preparation or a lost acknowledgement for this exact lease.
          saved = await storedOffer(code);
          if (!saved) throw error;
        }
      }
      if (!saved || !sameTarget(saved.target, target) || saved.expiresAt <= now()) throw new MudError("FORBIDDEN");
      if (phase === "prepare") {
        const indexKey = executionKey(target.executionId, target.step);
        const previouslyIndexed = () => indexed(target.executionId, target.step);
        const existing = await previouslyIndexed();
        if (!existing) {
          try {
            await save(executionPurpose, indexKey, { code }, target.expiresAt);
          } catch (error) {
            if ((await previouslyIndexed())?.code !== code) throw error;
          }
        } else if (existing.code !== code) {
          throw new MudError("FORBIDDEN");
        }
      } else if ((await indexed(target.executionId, target.step))?.code !== code) {
        throw new MudError("FORBIDDEN");
      }
      let opened = await read<ChatHandoffInput>(openedPurpose, code, ChatHandoffInputSchema);
      if (!opened && phase === "observe") {
        const start = now();
        let budget = launchWindow;
        // This reads only the receipt store, outside any transaction. It never
        // repeats the launch, changes the lease or consumes a second grant.
        for (let elapsed = 0; elapsed < budget; elapsed += observeInterval) {
          const delay = Math.min(observeInterval, Math.min(saved.expiresAt, start + budget) - now());
          if (delay <= 0) break;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          opened = await read<ChatHandoffInput>(openedPurpose, code, ChatHandoffInputSchema);
          if (opened) break;
          // Extend only when this exact anchor has claimed its single SDK call.
          // An idle or different stage still yields to the signed retry policy.
          if (budget === launchWindow && (elapsed + delay >= budget || now() >= start + budget)) {
            const launch = await read<LaunchReceipt>(launchPurpose, code, receiptSchema);
            if (launch && sameTarget(launch.target, target)) budget = observeWindow;
          }
        }
        const current = await find(code);
        if (!current || !sameTarget(current.target, target)) throw new MudError("FORBIDDEN");
      }
      if (saved.expiresAt <= now()) throw new MudError("FORBIDDEN");
      return { state: opened && sameTarget(opened, target) ? ("opened" as const) : ("waiting" as const) };
    },
    find,
    async forExecution(executionId: string, step?: "sidebar_draft", onlyUnused = false) {
      const index = await indexed(executionId, step);
      if (!index) return undefined;
      const offer = await storedOffer(index.code);
      if (!offer || offer.expiresAt <= now()) return undefined;
      if (onlyUnused && (await read<LaunchReceipt>(launchPurpose, index.code, receiptSchema))) return undefined;
      return index.code;
    },
    async launch(code: string, browser: string, target: ChatHandoffInput) {
      const offer = await find(code);
      if (!offer || !sameTarget(target, offer.target)) throw new MudError("FORBIDDEN");
      const receipt = randomBytes(32).toString("hex");
      const value = { browserDigest: digest(browser), receiptDigest: digest(receipt), target };
      await save(launchPurpose, code, value, offer.expiresAt);
      return receipt;
    },
    async confirm(code: string, browser: string, receipt: string) {
      const launch = await read<LaunchReceipt>(launchPurpose, code, receiptSchema);
      if (!launch || launch.browserDigest !== digest(browser) || launch.receiptDigest !== digest(receipt))
        throw new MudError("FORBIDDEN");
      const offer = await find(code);
      if (!offer || !sameTarget(launch.target, offer.target)) throw new MudError("FORBIDDEN");
      const { target } = offer;
      const opened = await read<ChatHandoffInput>(openedPurpose, code, ChatHandoffInputSchema);
      if (opened && sameTarget(opened, target)) return;
      // Make H5 completion durable before exposing the receipt to readers.
      // A retry acknowledges this same invocation, never another SDK call.
      if (target.step === "sidebar_draft" && completePage) await completePage(target);
      try {
        await save(openedPurpose, code, target, offer.expiresAt);
      } catch (error) {
        const confirmed = await read<ChatHandoffInput>(openedPurpose, code, ChatHandoffInputSchema);
        if (!confirmed || !sameTarget(confirmed, target)) throw error;
      }
    },
  };
}

export type FixedChatHandoff = ReturnType<typeof createFixedChatHandoff>;
