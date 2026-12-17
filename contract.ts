import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const claudeQuotaBucketSchema = z.object({
  group: z.string(),
  window: z.string(),
  usedPct: z.number().int().min(0).max(100),
  remainingPct: z.number().int().min(0).max(100),
  resetsAt: z.string().nullable(),
  locked: z.boolean(),
});
export type ClaudeQuotaBucket = z.infer<typeof claudeQuotaBucketSchema>;

export const claudeAccountSchema = z.object({
  id: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  useSystemHome: z.boolean(),
  configDir: z.string(),
  status: z.enum(["signed_in", "signed_out", "unknown"]),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  quotaExhaustedUntil: z.string().nullable(),
  quotaError: z.string().nullable(),
  quotas: z.array(claudeQuotaBucketSchema),
  assignedThreads: z.number().int().nonnegative(),
  isNextInRotation: z.boolean(),
});
export type ClaudeAccountView = z.infer<typeof claudeAccountSchema>;

export const pendingLoginSchema = z.object({
  sessionId: z.string(),
  accountId: z.string(),
  label: z.string(),
  authUrl: z.string(),
  wantsCode: z.boolean(),
  startedAt: z.string(),
});
export type PendingLoginView = z.infer<typeof pendingLoginSchema>;

export const hostStatusSchema = z.object({
  platform: z.string(),
  claudeFound: z.boolean(),
  claudePath: z.string().nullable(),
  poolDir: z.string(),
  cursor: z.number().int().nonnegative(),
  totalAssignedThreads: z.number().int().nonnegative(),
  accounts: z.array(claudeAccountSchema),
  pendingLogin: pendingLoginSchema.nullable(),
  problems: z.array(z.string()),
});
export type HostStatus = z.infer<typeof hostStatusSchema>;

export const resolvedThreadEnvSchema = z.object({
  accountId: z.string().nullable(),
  accountLabel: z.string().nullable(),
  accountEmail: z.string().nullable(),
  configDir: z.string().nullable(),
  useSystemHome: z.boolean(),
  newlyAssigned: z.boolean(),
});
export type ResolvedThreadEnv = z.infer<typeof resolvedThreadEnvSchema>;

export const emailPolicySchema = z.object({
  email: z.string().min(1),
  enabled: z.boolean(),
  reason: z.string().nullable(),
  updatedAt: z.number().int().nonnegative(),
});
export type EmailPolicy = z.infer<typeof emailPolicySchema>;

export const failoverResultSchema = z.object({
  switched: z.boolean(),
  previousAccountId: z.string().nullable(),
  previousAccountEmail: z.string().nullable(),
  pausedAccount: z.boolean(),
  boundThreadIds: z.array(z.string()),
  nextAccountId: z.string().nullable(),
  nextAccountLabel: z.string().nullable(),
  reason: z.string(),
});
export type FailoverResult = z.infer<typeof failoverResultSchema>;

export const threadAccountInfoSchema = z.object({
  threadId: z.string(),
  hostId: z.string().nullable(),
  accountId: z.string().nullable(),
  accountLabel: z.string().nullable(),
  accountEmail: z.string().nullable(),
  accounts: z.array(claudeAccountSchema),
});
export type ThreadAccountInfo = z.infer<typeof threadAccountInfoSchema>;

export const hostContract = defineRpcContract({
  status: {
    input: z.object({}).strict(),
    output: hostStatusSchema,
    experimental_retryable: true,
  },
  resolveThreadAccount: {
    input: z
      .object({
        threadId: z.string().nullable(),
        emailPolicies: z.array(emailPolicySchema).optional(),
      })
      .strict(),
    output: resolvedThreadEnvSchema,
  },
  failoverThread: {
    input: z
      .object({
        threadId: z.string().min(1),
        reason: z.string(),
        retryAtMs: z.number().int().nullable().optional(),
        pauseAccount: z.boolean().optional(),
        policyUpdatedAt: z.number().int().nonnegative().optional(),
      })
      .strict(),
    output: failoverResultSchema,
  },
  switchThreadAccount: {
    input: z
      .object({
        threadId: z.string().min(1),
        accountId: z.string().min(1),
      })
      .strict(),
    output: resolvedThreadEnvSchema,
  },
  getThreadAccount: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({
      accountId: z.string().nullable(),
      accountLabel: z.string().nullable(),
      accountEmail: z.string().nullable(),
      accounts: z.array(claudeAccountSchema),
    }),
    experimental_retryable: true,
  },
  checkAccounts: {
    input: z.object({ id: z.string().optional() }).strict(),
    output: hostStatusSchema,
  },
  importCliAccount: {
    input: z.object({ label: z.string().optional() }).strict(),
    output: hostStatusSchema,
  },
  startLogin: {
    input: z
      .object({
        id: z.string().optional(),
        label: z.string().optional(),
      })
      .strict(),
    output: hostStatusSchema,
  },
  completeLogin: {
    input: z
      .object({
        sessionId: z.string().optional(),
        code: z.string().min(1),
      })
      .strict(),
    output: hostStatusSchema,
  },
  cancelLogin: {
    input: z.object({ sessionId: z.string().optional() }).strict(),
    output: hostStatusSchema,
  },
  updateAccount: {
    input: z
      .object({
        id: z.string().min(1),
        enabled: z.boolean().optional(),
        label: z.string().optional(),
        makeNext: z.boolean().optional(),
        clearQuota: z.boolean().optional(),
        pauseReason: z.string().nullable().optional(),
        policyUpdatedAt: z.number().int().nonnegative().optional(),
      })
      .strict(),
    output: hostStatusSchema,
  },
  applyEmailPolicies: {
    input: z
      .object({
        policies: z.array(emailPolicySchema),
      })
      .strict(),
    output: z.object({
      status: hostStatusSchema,
      pausedThreadIds: z.array(z.string()),
    }),
  },
  listAccountThreads: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({
      threadIds: z.array(z.string()),
      email: z.string().nullable(),
    }),
  },
  removeAccount: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: hostStatusSchema,
  },
});

export const hostEntrySchema = z.object({
  hostId: z.string(),
  name: z.string(),
  connected: z.boolean(),
  status: hostStatusSchema.nullable(),
  error: z.string().nullable(),
});
export type HostEntry = z.infer<typeof hostEntrySchema>;

export const rpcContract = defineRpcContract({
  hosts: {
    input: z.object({ hostId: z.string().optional() }).strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  checkAccounts: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  importCliAccount: {
    input: z
      .object({
        hostId: z.string(),
        label: z.string().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  startLogin: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string().optional(),
        label: z.string().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  completeLogin: {
    input: z
      .object({
        hostId: z.string(),
        sessionId: z.string().optional(),
        code: z.string().min(1),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  cancelLogin: {
    input: z
      .object({
        hostId: z.string(),
        sessionId: z.string().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  updateAccount: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string().min(1),
        enabled: z.boolean().optional(),
        label: z.string().optional(),
        makeNext: z.boolean().optional(),
        clearQuota: z.boolean().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  removeAccount: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string().min(1),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  threadAccount: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: threadAccountInfoSchema,
  },
  switchThreadAccount: {
    input: z
      .object({
        threadId: z.string().min(1),
        accountId: z.string().min(1),
      })
      .strict(),
    output: threadAccountInfoSchema,
  },
});
