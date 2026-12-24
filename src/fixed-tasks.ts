import type {
  AffectedFixedTaskQuery,
  AffectedFixedTasks,
  FixedTaskAccess,
  FixedTaskClient,
  ListFixedTasks,
  PublishFixedTask,
  SubmitFixedTask,
  SearchWecomRecipients,
} from "../contracts/fixed-task-authority.js";
import { terminalFlow } from "../application/fixed-task-authority.js";
import type { Subject } from "../contracts/index.js";
import { MudError } from "../domain/errors.js";
import type { WorkFlowTasks } from "../application/work-plugins.js";
import type { PublishedActionTasks } from "../application/published-action-tasks.js";
import type { BindingStore, BindingTransaction } from "../domain/terminal-binding.js";
import type { TerminalUseStore } from "../domain/terminal-use.js";

export function createFixedTasks({
  store,
  activeMember,
  terminalUse,
  account,
  accountNameTargets,
  client,
  channelAppId,
  trial,
  publishedActions,
  flows,
  listAccounts,
  builtin,
  searchRecipients,
  management,
}: {
  management?:import('./execution-management.js').Management;
  builtin?: import("../application/work-plugins.js").WorkPlugins["builtin"];
  searchRecipients?: ReturnType<typeof import("../application/bound-customer.js").createRecipientSearch>;
  store: BindingStore;
  activeMember(actor: Subject): Promise<boolean>;
  terminalUse(actor: Subject, terminalId: string): Promise<boolean>;
  account: TerminalUseStore["account"];
  accountNameTargets?: TerminalUseStore["accountNameTargets"];
  client: FixedTaskClient;
  channelAppId: string | undefined;
  trial?: { accountId: string; targetId: string };
  flows?: Pick<WorkFlowTasks, "options" | "resolve">;
  listAccounts?: TerminalUseStore["listAccounts"];
  publishedActions?: Pick<PublishedActionTasks, "options" | "resolve">;
}) {
  async function access({ tenantId, userId }: Subject): Promise<FixedTaskAccess> {
    if (!(await activeMember({ tenantId, userId }))) throw new MudError("NOT_FOUND");
    // This slice creates personal Tasks. Until the Workspace tree supplies
    // inherited ownership, only the personal Owner and explicit Task Use apply.
    return {
      tenantId,
      userId,
      memberWorkspaceIds: [tenantId],
      managerWorkspaceIds: [],
    };
  }

  async function ownTerminal(tx: BindingTransaction, actor: Subject, terminalId: string) {
    const terminal = await tx.lockTerminal(terminalId, actor.tenantId);
    if (terminal?.ownerUserId !== actor.userId || terminal.accessState === "revoked")
      throw new MudError("NOT_FOUND");
  }

  async function readableScope(
    actor: Subject,
    scope: AffectedFixedTasks["scope"],
  ): Promise<AffectedFixedTaskQuery["scope"]> {
    if (scope.type === "terminal") {
      if (!(await terminalUse(actor, scope.terminalId))) throw new MudError("NOT_FOUND");
      return scope;
    }
    const target = await account(actor, scope.accountId);
    if (!target) throw new MudError("NOT_FOUND");
    return target.permission === "own" ? { ...scope, own: true } : scope;
  }

  function ownedAccount(actor: Subject, terminalId: string) {
    return store.transaction(async (tx) => {
      await ownTerminal(tx, actor, terminalId);
      const bound = await tx.accountForTerminal(terminalId, actor.tenantId);
      if (!bound || bound.ownerUserId !== actor.userId) throw new MudError("NOT_FOUND");
      return bound;
    });
  }

  async function sendAccount(actor: Subject, accountId: string) {
    if (!channelAppId || !accountNameTargets) throw new MudError("UNAVAILABLE");
    const [target] = await accountNameTargets(actor, [accountId]);
    if (!target?.terminalId || target.accountId !== accountId) throw new MudError("NOT_FOUND");
    const bound = await ownedAccount(actor, target.terminalId);
    if (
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

  async function trialTarget(actor: Subject, terminalId: string) {
    if (!trial || !channelAppId || !accountNameTargets) throw new MudError("NOT_FOUND");
    await access(actor);
    const bound = await ownedAccount(actor, terminalId);
    if (bound.accountId !== trial.accountId) throw new MudError("NOT_FOUND");
    const [target] = await accountNameTargets(actor, [bound.accountId], terminalId);
    if (target?.terminalId !== terminalId || target.bindingVersion !== bound.bindingVersion)
      throw new MudError("NOT_FOUND");
    return { bound, instanceId: target.instanceId, channelAppId, targetId: trial.targetId };
  }

  async function terminalForTrial(actor: Subject, accountId: string) {
    if (!trial || trial.accountId !== accountId || !accountNameTargets) throw new MudError("NOT_FOUND");
    const [target] = await accountNameTargets(actor, [accountId]);
    if (!target?.terminalId) throw new MudError("NOT_FOUND");
    return target.terminalId;
  }

  return {
    management,
    access,
    sendAccount,
    async retry(actor: Subject, input: { taskId: string; executionId: string }) {
      if (!client.retry) throw new MudError("UNAVAILABLE");
      return client.retry({ ...input, access: await access(actor) });
    },
    async recipients(actor: Subject, input: SearchWecomRecipients) {
      await access(actor);
      if (!searchRecipients) throw new MudError("UNAVAILABLE");
      const scope = await sendAccount(actor, input.accountId);
      if (!management) await builtin?.(actor, "send");
      const result = await searchRecipients(scope, input);
      await access(actor);
      return result;
    },
    async submit(actor: Subject, input: SubmitFixedTask) {
      await access(actor);
      if (!channelAppId) throw new MudError("UNAVAILABLE");
      if (!input.text.trim()) throw new MudError("INVALID_INPUT");
      const { tenantId, userId } = actor;
      const account = await ownedAccount(actor, input.terminalId);
      const workPlugin = await builtin?.(actor, "send");
      return client.submit({
        ...input,
        ...(workPlugin && { workPlugin, handoffRequired: true }),
        tenantId,
        ownerWorkspaceId: tenantId,
        ownerUserId: userId,
        actorUserId: userId,
        channelAppId,
        accountId: account.accountId,
        bindingVersion: account.bindingVersion,
      });
    },
    async options(
      actor: Subject,
      configured = false,
      actionCursor?: string,
      actionFlows = false,
      flowCursor?: string,
      flowAccountCursor?: string,
    ) {
      if ((actionCursor && !configured) || ((flowCursor || flowAccountCursor) && !actionFlows))
        throw new MudError("INVALID_INPUT");
      await access(actor);
      const accounts =
        actionFlows && flows && listAccounts ? await listAccounts(actor, flowAccountCursor, 33, true) : [];
      const flowOptions = actionFlows &&
        flows && {
          ...(await flows.options(actor, flowCursor)),
          flowAccounts: accounts
            .slice(0, 32)
            .flatMap(({ accountId, terminal }) => (terminal ? [{ accountId, label: terminal.name }] : [])),
          ...(accounts.length > 32 && { nextFlowAccountCursor: accounts[31]!.accountId }),
        };
      const empty = { accounts: [], types: [], ...flowOptions };
      if (!trial) return empty;
      try {
        await trialTarget(actor, await terminalForTrial(actor, trial.accountId));
      } catch (error) {
        if (error instanceof MudError && error.code === "NOT_FOUND") return empty;
        throw error;
      }
      return {
        ...flowOptions,
        ...(configured && publishedActions && (await publishedActions.options(actor, actionCursor))),
        accounts: [{ accountId: trial.accountId, label: "彦祖" }],
        types: [
          { type: "fixed_test_send" as const, label: "固定测试发送", recipient: "企鹅", text: "maia 任务实测" },
        ],
      };
    },
    async publish(actor: Subject, input: PublishFixedTask) {
      await access(actor);
      if(input.type==="execution_template"){
        if(!management)throw new MudError("UNAVAILABLE");
        return management.publish(actor,input,await sendAccount(actor,input.accountId));
      }
      if (input.type === "wecom_send") {
        if (!input.text.trim()) throw new MudError("INVALID_INPUT");
        if (!builtin) throw new MudError("INCOMPATIBLE");
        const scope = await sendAccount(actor, input.accountId);
        const workPlugin = await builtin(actor, "send");
        return client.submit({
          ...scope,
          ownerWorkspaceId: actor.tenantId,
          actorUserId: actor.userId,
          targetId: input.targetId,
          text: input.text,
          requestId: input.requestId,
          workPlugin,
          handoffRequired: true,
        });
      }
      if (input.type === "action_flow"||input.type==="desktop_action") {
        if (!flows) throw new MudError("INCOMPATIBLE");
        if(input.type==="desktop_action"&&!management)throw new MudError("UNAVAILABLE");
        const { fixedDefinition, text } = input.type==="desktop_action"
          ?await management!.assets.resolveAction(actor,input.actionId,input.actionVersion,input.inputs)
          :await flows.resolve(actor, input.action, input.inputs);
        if ("terminalId" in input) {
          if (!terminalFlow(fixedDefinition)) throw new MudError("INCOMPATIBLE");
          await store.transaction((tx) => ownTerminal(tx, actor, input.terminalId));
          return client.submit({
            tenantId: actor.tenantId,
            ownerWorkspaceId: actor.tenantId,
            ownerUserId: actor.userId,
            actorUserId: actor.userId,
            terminalId: input.terminalId,
            instanceId: null,
            accountId: null,
            bindingVersion: null,
            channelAppId: null,
            targetId: null,
            requestId: input.requestId,
            text,
            fixedDefinition,
          });
        }
        if (terminalFlow(fixedDefinition) || !channelAppId || !accountNameTargets)
          throw new MudError("INCOMPATIBLE");
        const [target] = await accountNameTargets(actor, [input.accountId]);
        if (!target?.terminalId || target.accountId !== input.accountId) throw new MudError("NOT_FOUND");
        const bound = await ownedAccount(actor, target.terminalId);
        if (bound.accountId !== input.accountId || bound.bindingVersion !== target.bindingVersion)
          throw new MudError("NOT_FOUND");
        return client.submit({
          tenantId: actor.tenantId,
          ownerWorkspaceId: actor.tenantId,
          ownerUserId: actor.userId,
          actorUserId: actor.userId,
          terminalId: target.terminalId,
          instanceId: target.instanceId,
          accountId: bound.accountId,
          bindingVersion: bound.bindingVersion,
          channelAppId,
          targetId: bound.accountId,
          requestId: input.requestId,
          text,
          fixedDefinition,
        });
      }
      const terminalId = await terminalForTrial(actor, input.accountId);
      const { bound, instanceId, channelAppId: trialChannel, targetId } = await trialTarget(actor, terminalId);
      const { requestId } = input;
      let configured: Awaited<ReturnType<PublishedActionTasks["resolve"]>> | undefined;
      if ("action" in input) {
        if (!publishedActions) throw new MudError("INCOMPATIBLE");
        configured = await publishedActions.resolve(actor, input.action, input.inputs, "企鹅");
      }
      const workPlugin = configured ? undefined : await builtin?.(actor, "send");
      const text = configured?.text ?? `maia 任务实测 #${requestId.slice(-6).toUpperCase()}`;
      return client.submit({
        tenantId: actor.tenantId,
        ownerWorkspaceId: actor.tenantId,
        ownerUserId: actor.userId,
        actorUserId: actor.userId,
        terminalId,
        instanceId,
        accountId: bound.accountId,
        bindingVersion: bound.bindingVersion,
        channelAppId: trialChannel,
        targetId,
        requestId,
        text,
        handoffRequired: true,
        ...(configured && { fixedDefinition: configured.fixedDefinition }),
        ...(workPlugin && { workPlugin }),
      });
    },
    async list(actor: Subject, { includeCounts, ...filters }: ListFixedTasks) {
      if (!client.list) throw new MudError("UNAVAILABLE");
      const page = await client.list({
        ...filters,
        access: await access(actor),
        limit: 20,
        ...(includeCounts && { includeCounts: true }),
      });
      await access(actor);
      return page;
    },
    async affected(actor: Subject, input: AffectedFixedTasks) {
      const context = await access(actor);
      const scope = await readableScope(actor, input.scope);
      const page = await client.affected({ ...input, scope, access: context });
      const current = await readableScope(actor, input.scope);
      if ("own" in scope && !("own" in current)) throw new MudError("NOT_FOUND");
      return page;
    },
    async queue(actor: Subject, terminalId: string) {
      const context = await access(actor);
      const scope = { type: "terminal" as const, terminalId };
      await readableScope(actor, scope);
      if (!client.queue) throw new MudError("UNAVAILABLE");
      const result = await client.queue({ access: context, terminalId });
      await access(actor);
      await readableScope(actor, scope);
      return result;
    },
    async detail(actor: Subject, taskId: string, includePublishedAction?: true) {
      const detail = await client.detail({
        access: await access(actor),
        taskId,
        ...(includePublishedAction && { includePublishedAction }),
      });
      await access(actor);
      return detail;
    },
  };
}
export type FixedTasks = ReturnType<typeof createFixedTasks>;
