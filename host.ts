import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract.js";
import { ClaudePoolService } from "./src/modules/pool/services/pool-service.js";

const poolService = new ClaudePoolService();

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    status: () => poolService.getStatus(),
    resolveThreadAccount: ({ threadId, emailPolicies }) =>
      poolService.resolveThreadAccount(threadId, emailPolicies),
    failoverThread: ({ threadId, reason, retryAtMs, pauseAccount, policyUpdatedAt }) =>
      poolService.failoverThread({
        threadId,
        reason,
        retryAtMs: retryAtMs ?? null,
        pauseAccount,
        policyUpdatedAt,
      }),
    switchThreadAccount: ({ threadId, accountId }) =>
      poolService.switchThreadAccount(threadId, accountId),
    getThreadAccount: ({ threadId }) => poolService.getThreadAccount(threadId),
    checkAccounts: ({ id }) => poolService.checkAccounts(id),
    importCliAccount: ({ label }) => poolService.importCliAccount({ label }),
    startLogin: ({ id, label }, context) =>
      poolService.startLogin({
        id,
        label,
        retainWorker: () => {
          const lease = context.experimental_retainWorker?.();
          return () => lease?.dispose();
        },
      }),
    completeLogin: ({ sessionId, code }) => poolService.completeLogin({ sessionId, code }),
    cancelLogin: ({ sessionId }) => poolService.cancelLogin({ sessionId }),
    updateAccount: ({ id, enabled, label, makeNext, clearQuota, pauseReason, policyUpdatedAt }) =>
      poolService.updateAccount({ id, enabled, label, makeNext, clearQuota, pauseReason, policyUpdatedAt }),
    applyEmailPolicies: ({ policies }) => poolService.applyEmailPolicies(policies),
    listAccountThreads: ({ id }) => poolService.listAccountThreads(id),
    removeAccount: ({ id }) => poolService.removeAccount(id),
  },
  dispose: async () => {
    poolService.dispose();
  },
});
