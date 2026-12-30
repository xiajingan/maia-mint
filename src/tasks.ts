import type { SearchWecomRecipients } from "../contracts/recipients.js";
import type { Subject } from "../contracts/index.js";
import { MudError } from "../domain/errors.js";
import type { Management, Input } from "./execution-management.js";
import type {
  BindingStore,
  BindingTransaction,
} from "../domain/terminal-binding.js";
import type { TerminalUseStore } from "../domain/terminal-use.js";

export function createTasks({
  store,
  activeMember,
  accountNameTargets,
  listAccounts,
  channelAppId,
  searchRecipients,
  management,
}: {
  management: Management;
  searchRecipients?: ReturnType<
    typeof import("../application/bound-customer.js").createRecipientSearch
  >;
  store: BindingStore;
  activeMember(actor: Subject): Promise<boolean>;
  accountNameTargets: TerminalUseStore["accountNameTargets"];
  listAccounts: TerminalUseStore["listAccounts"];
  channelAppId: string | undefined;
}) {
  async function access(actor: Subject) {
    if (!(await activeMember(actor))) throw new MudError("NOT_FOUND");
  }
  async function ownTerminal(
    tx: BindingTransaction,
    actor: Subject,
    terminalId: string,
  ) {
    const terminal = await tx.lockTerminal(terminalId, actor.tenantId);
    if (
      terminal?.ownerUserId !== actor.userId ||
      terminal.accessState === "revoked"
    )
      throw new MudError("NOT_FOUND");
  }

  function ownedAccount(actor: Subject, terminalId: string) {
    return store.transaction(async (tx) => {
      await ownTerminal(tx, actor, terminalId);
      const bound = await tx.accountForTerminal(terminalId, actor.tenantId);
      if (!bound || bound.ownerUserId !== actor.userId)
        throw new MudError("NOT_FOUND");
      return bound;
    });
  }

  async function sendAccount(actor: Subject, accountId: string) {
    if (!channelAppId || !accountNameTargets) throw new MudError("UNAVAILABLE");
    const [target] = await accountNameTargets(actor, [accountId]);
    if (!target || target.accountId !== accountId) throw new MudError("NOT_FOUND");
    const bound = target.terminalId
      ? await ownedAccount(actor, target.terminalId)
      : await store.transaction(tx => tx.accountForMember(target.instanceId, target.contactId));
    if (
      !bound || bound.ownerUserId !== actor.userId ||
      bound.terminalId !== target.terminalId ||
      bound.accountId !== accountId ||
      bound.bindingVersion !== target.bindingVersion ||
      bound.contactId !== target.contactId
    )
      throw new MudError("NOT_FOUND");
    return {
      tenantId: actor.tenantId,
      ownerUserId: actor.userId,
      instanceId: target.instanceId,
      terminalId: target.terminalId,
      accountId,
      bindingVersion: bound.bindingVersion,
      channelAppId,
    };
  }

  management.followups?.setAccess(async (actor, accountId) => {
    await access(actor);
    return sendAccount(actor, accountId);
  });

  return {
    access,
    sendAccount,
    management,
    async options(actor: Subject, cursor?: string) {
      await access(actor);
      const accounts = await listAccounts(actor, cursor, 33, true);
      return {
        accounts: accounts
          .slice(0, 32)
          .map(({ accountId, terminal }) =>
            ({ accountId, label: terminal?.name ?? "未关联终端", hasTerminal: !!terminal }),
          ),
        ...(accounts.length > 32 && { nextCursor: accounts[31]!.accountId }),
      };
    },
    async recipients(actor: Subject, input: SearchWecomRecipients) {
      await access(actor);
      if (!searchRecipients) throw new MudError("UNAVAILABLE");
      const scope = await sendAccount(actor, input.accountId);
      const result = await searchRecipients(scope, input);
      await access(actor);
      return result;
    },
    async publish(actor: Subject, input: Input) {
      await access(actor);
      return management.publish(
        actor,
        input,
        await sendAccount(actor, input.accountId),
      );
    },
  };
}
export type Tasks = ReturnType<typeof createTasks>;
