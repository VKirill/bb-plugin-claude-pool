import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  hostContract,
  rpcContract,
  type EmailPolicy,
  type HostEntry,
  type HostStatus,
  type ThreadAccountInfo,
} from "./contract.js";
import { classifyFailoverReason, normalizeAccountEmail } from "./src/modules/pool/models/pool-types.js";

export { rpcContract } from "./contract.js";

const CLAUDE_PROVIDER_ID = "claude-code";
const MAX_AUTO_FAILOVER_ATTEMPTS = 3;
const THREAD_HOST_KV_PREFIX = "thread-host:";
const ACCOUNT_POLICIES_KV_KEY = "account-email-policies";

function formatHostStatusText(entries: HostEntry[]): string {
  const lines: string[] = [];
  for (const h of entries) {
    lines.push(`Host: ${h.name} (${h.hostId}) — ${h.connected ? "connected" : "offline"}`);
    if (h.error) {
      lines.push(`  Error: ${h.error}`);
      continue;
    }
    if (!h.status) {
      lines.push("  No status available.");
      continue;
    }
    const st = h.status;
    lines.push(`  Claude CLI: ${st.claudeFound ? st.claudePath : "not found"}`);
    lines.push(`  Pool directory: ${st.poolDir} · Threads assigned: ${st.totalAssignedThreads}`);
    if (st.accounts.length === 0) {
      lines.push("  Accounts: none (run `bb claude-pool import` or `bb claude-pool login`)");
    } else {
      lines.push(`  Accounts (${st.accounts.length}):`);
      for (const acc of st.accounts) {
        const flags = [
          acc.status,
          acc.enabled ? "enabled" : "paused",
          ...(acc.useSystemHome ? ["system-cli"] : ["isolated"]),
          ...(acc.plan ? [acc.plan] : []),
          ...(acc.quotaExhaustedUntil ? [`QUOTA LIMIT until ${acc.quotaExhaustedUntil}`] : []),
          ...(acc.isNextInRotation ? ["NEXT"] : []),
        ].join(", ");
        const quotaSummary =
          acc.quotas.length > 0
            ? acc.quotas
                .map((q) => `${q.group} ${q.window}: ${q.remainingPct}% left (${q.usedPct}% used)`)
                .join(" | ")
            : "";
        lines.push(
          `    - ${acc.id} (${acc.label}${acc.email ? `, ${acc.email}` : ""}) [${flags}] · threads: ${acc.assignedThreads}${quotaSummary ? `\n      quotas: ${quotaSummary}` : ""}`,
        );
      }
    }
    if (st.pendingLogin) {
      lines.push(`  Pending sign-in (${st.pendingLogin.accountId}): ${st.pendingLogin.authUrl}`);
      lines.push(`  Complete with: bb claude-pool code <CODE> --host ${h.hostId}`);
    }
    for (const problem of st.problems) {
      lines.push(`  Problem: ${problem}`);
    }
  }
  return lines.join("\n");
}

function parseCliFlags(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

export default function plugin(bb: BbPluginApi): void {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const threadHostCache = new Map<string, string>();
  const activeFailovers = new Set<string>();
  let cachedPolicies: Record<string, EmailPolicy> | null = null;
  let policyVersion = 0;
  const syncedHostVersions = new Map<string, number>();

  async function loadPolicies(): Promise<EmailPolicy[]> {
    if (cachedPolicies === null) {
      const next: Record<string, EmailPolicy> = {};
      let maxUpdatedAt = 0;
      try {
        const stored = await bb.storage.kv.get<Record<string, EmailPolicy>>(ACCOUNT_POLICIES_KV_KEY);
        if (stored && typeof stored === "object") {
          for (const raw of Object.values(stored)) {
            if (!raw || typeof raw !== "object") continue;
            const email = normalizeAccountEmail(raw.email);
            if (!email || typeof raw.enabled !== "boolean" || typeof raw.updatedAt !== "number") {
              continue;
            }
            next[email] = {
              email,
              enabled: raw.enabled,
              reason: typeof raw.reason === "string" ? raw.reason : null,
              updatedAt: Math.max(0, Math.floor(raw.updatedAt)),
            };
            if (next[email]!.updatedAt > maxUpdatedAt) {
              maxUpdatedAt = next[email]!.updatedAt;
            }
          }
        }
      } catch {
        // non-fatal
      }
      cachedPolicies = next;
      policyVersion = maxUpdatedAt;
    }
    return Object.values(cachedPolicies);
  }

  function nextPolicyTimestamp(): number {
    return Math.max(Date.now(), policyVersion + 1);
  }

  async function saveEmailPolicy(
    email: string | null | undefined,
    enabled: boolean,
    reason: string | null,
    updatedAt: number,
  ): Promise<EmailPolicy | null> {
    const normalized = normalizeAccountEmail(email);
    if (!normalized) return null;
    await loadPolicies();
    const policy: EmailPolicy = {
      email: normalized,
      enabled,
      reason,
      updatedAt: Math.max(0, Math.floor(updatedAt)),
    };
    cachedPolicies![normalized] = policy;
    if (policy.updatedAt > policyVersion) {
      policyVersion = policy.updatedAt;
    }
    try {
      await bb.storage.kv.set(ACCOUNT_POLICIES_KV_KEY, cachedPolicies);
    } catch {
      // non-fatal
    }
    return policy;
  }

  async function stopRunningBoundThreads(
    hostId: string,
    boundThreadIds: readonly string[],
  ): Promise<number> {
    if (boundThreadIds.length === 0) return 0;
    const boundSet = new Set(boundThreadIds);
    let stopped = 0;
    try {
      const running = await bb.sdk.threads.listRunning();
      const candidates = running.filter(
        (t) => boundSet.has(t.id) && (t.hostId === null || t.hostId === hostId),
      );
      for (const candidate of candidates) {
        try {
          const thread = await bb.sdk.threads.get({ threadId: candidate.id });
          if (thread.providerId !== CLAUDE_PROVIDER_ID) continue;
          await bb.sdk.threads.stop({ threadId: candidate.id });
          stopped += 1;
        } catch {
          // Thread may have already stopped or disappeared
        }
      }
    } catch (err) {
      bb.log.warn(
        `claude-pool could not stop active threads on host ${hostId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (stopped > 0) {
      bb.log.info(`claude-pool stopped ${stopped} active Claude session(s) on host ${hostId} after pause.`);
    }
    return stopped;
  }

  async function propagatePoliciesToOtherHosts(
    sourceHostId: string,
  ): Promise<Map<string, HostStatus>> {
    const overrides = new Map<string, HostStatus>();
    const policies = await loadPolicies();
    if (policies.length === 0) return overrides;
    const targetVersion = policyVersion;
    try {
      const listed = await bb.sdk.hosts.list();
      const targets = listed.filter((h) => h.status === "connected" && h.id !== sourceHostId);
      await Promise.all(
        targets.map(async (h) => {
          try {
            const res = await host.call("applyEmailPolicies", { policies }, { hostId: h.id });
            syncedHostVersions.set(h.id, targetVersion);
            overrides.set(h.id, res.status);
            if (res.pausedThreadIds.length > 0) {
              await stopRunningBoundThreads(h.id, res.pausedThreadIds);
            }
          } catch (err) {
            bb.log.warn(
              `claude-pool policy sync skipped on host ${h.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }),
      );
    } catch {
      // non-fatal
    }
    return overrides;
  }

  async function rememberThreadHost(threadId: string, hostId: string): Promise<void> {
    if (threadHostCache.get(threadId) === hostId) return;
    threadHostCache.set(threadId, hostId);
    if (threadHostCache.size > 2000) {
      const firstKey = threadHostCache.keys().next().value;
      if (firstKey) threadHostCache.delete(firstKey);
    }
    try {
      await bb.storage.kv.set(`${THREAD_HOST_KV_PREFIX}${threadId}`, hostId);
    } catch {
      // non-fatal
    }
  }

  async function resolveThreadHostId(threadId: string): Promise<string | null> {
    const cached = threadHostCache.get(threadId);
    if (cached) return cached;
    try {
      const stored = await bb.storage.kv.get<string>(`${THREAD_HOST_KV_PREFIX}${threadId}`);
      if (typeof stored === "string" && stored) {
        threadHostCache.set(threadId, stored);
        return stored;
      }
    } catch {
      // ignore
    }
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.environmentId) {
        const env = await bb.sdk.environments.get({ environmentId: thread.environmentId });
        if (env && "hostId" in env && typeof env.hostId === "string" && env.hostId) {
          await rememberThreadHost(threadId, env.hostId);
          return env.hostId;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  // Hook directly into BB's built-in `claude-code` provider to assign per-thread CLAUDE_CONFIG_DIR
  bb.providers.experimental_contributeEnv(CLAUDE_PROVIDER_ID, async (context) => {
    try {
      if (context.threadId) {
        void rememberThreadHost(context.threadId, context.hostId);
      }
      const policies = await loadPolicies();
      const targetVersion = policyVersion;
      const needsSync =
        policies.length > 0 && (syncedHostVersions.get(context.hostId) ?? 0) < targetVersion;
      const resolved = await host.call(
        "resolveThreadAccount",
        {
          threadId: context.threadId ?? null,
          ...(needsSync ? { emailPolicies: policies } : {}),
        },
        { hostId: context.hostId },
      );
      if (needsSync) {
        syncedHostVersions.set(context.hostId, targetVersion);
      }
      if (!resolved.accountId || !resolved.configDir) {
        return [];
      }
      // For the default system `~/.claude` account, leave CLAUDE_CONFIG_DIR unset so Claude Code
      // uses its default macOS Keychain service (`Claude Code-credentials`) and `~/.claude.json`.
      // Only isolated pool slots need `CLAUDE_CONFIG_DIR` overridden.
      if (resolved.useSystemHome) {
        return [];
      }
      return [
        {
          name: "CLAUDE_CONFIG_DIR",
          value: resolved.configDir,
          reason: `Claude Code Account Pool assigned ${resolved.accountLabel ?? resolved.accountId} (${resolved.accountId})`,
        },
      ];
    } catch (err) {
      bb.log.warn(
        `claude-pool env contribution skipped on host ${context.hostId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  });

  // Automatic failover when a Claude Code turn hits a quota / rate-limit / auth error
  bb.events.on("turn.failed", async (event) => {
    if (event.attemptNumber > MAX_AUTO_FAILOVER_ATTEMPTS) return;
    if (activeFailovers.has(event.threadId)) return;

    const classification = classifyFailoverReason({
      errorCategory: event.errorInfo?.category ?? null,
      httpStatusCode: event.errorInfo?.httpStatusCode ?? null,
      providerCode: event.errorInfo?.providerCode ?? null,
      rateLimitStatus: event.rateLimits?.status ?? null,
      rateLimitReachedReason: event.rateLimits?.reachedReason ?? null,
    });
    if (!classification.shouldFailover) return;

    activeFailovers.add(event.threadId);
    try {
      const thread = await bb.sdk.threads.get({ threadId: event.threadId });
      if (thread.providerId !== CLAUDE_PROVIDER_ID) return;

      const hostId = await resolveThreadHostId(event.threadId);
      if (!hostId) return;

      // Extract earliest future reset time if Anthropic reported one
      let retryAtMs: number | null = null;
      if (event.rateLimits?.windows) {
        for (const w of event.rateLimits.windows) {
          if (typeof w.resetsAtMs === "number" && w.resetsAtMs > Date.now()) {
            if (retryAtMs === null || w.resetsAtMs > retryAtMs) {
              retryAtMs = w.resetsAtMs;
            }
          }
        }
      }

      await loadPolicies();
      const policyUpdatedAt = classification.shouldPause ? nextPolicyTimestamp() : undefined;
      const failover = await host.call(
        "failoverThread",
        {
          threadId: event.threadId,
          reason: classification.reason,
          retryAtMs,
          ...(classification.shouldPause ? { pauseAccount: true, policyUpdatedAt } : {}),
        },
        { hostId },
      );

      if (failover.pausedAccount) {
        if (failover.previousAccountEmail && policyUpdatedAt !== undefined) {
          await saveEmailPolicy(
            failover.previousAccountEmail,
            false,
            classification.reason,
            policyUpdatedAt,
          );
          syncedHostVersions.set(hostId, policyVersion);
          void propagatePoliciesToOtherHosts(hostId);
        }
        if (failover.boundThreadIds.length > 0) {
          void stopRunningBoundThreads(hostId, failover.boundThreadIds);
        }
      }

      if (!failover.switched || !failover.nextAccountId) {
        bb.log.info(`claude-pool failover unavailable for thread ${event.threadId}: ${failover.reason}`);
        return;
      }

      bb.log.info(`claude-pool failover for thread ${event.threadId}: ${failover.reason}`);

      // Release the loaded Claude Code process so the retry launches with the new CLAUDE_CONFIG_DIR
      try {
        await bb.sdk.threads.stop({ threadId: event.threadId });
      } catch {
        // Thread may already be stopped after turn failure
      }

      await bb.sdk.threads.retry({
        threadId: event.threadId,
        turnRequestId: event.requestId,
        reason: `Claude Pool failover -> ${failover.nextAccountLabel ?? failover.nextAccountId}`,
      });
    } catch (err) {
      bb.log.warn(
        `claude-pool failover error for thread ${event.threadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      activeFailovers.delete(event.threadId);
    }
  });

  async function collectHosts(
    filterHostId?: string,
    overrides?: Map<string, HostStatus>,
  ): Promise<HostEntry[]> {
    const policies = await loadPolicies();
    const targetVersion = policyVersion;
    const listed = await bb.sdk.hosts.list();
    const rows = listed.filter((h) => !filterHostId || h.id === filterHostId);
    return Promise.all(
      rows.map(async (h): Promise<HostEntry> => {
        const connected = h.status === "connected";
        if (!connected) {
          return { hostId: h.id, name: h.name || h.id, connected, status: null, error: null };
        }
        const overridden = overrides?.get(h.id);
        if (overridden) {
          return {
            hostId: h.id,
            name: h.name || h.id,
            connected,
            status: overridden,
            error: null,
          };
        }
        try {
          const needsSync =
            policies.length > 0 && (syncedHostVersions.get(h.id) ?? 0) < targetVersion;
          if (needsSync) {
            const res = await host.call("applyEmailPolicies", { policies }, { hostId: h.id });
            syncedHostVersions.set(h.id, targetVersion);
            if (res.pausedThreadIds.length > 0) {
              void stopRunningBoundThreads(h.id, res.pausedThreadIds);
            }
            return { hostId: h.id, name: h.name || h.id, connected, status: res.status, error: null };
          }
          const status = await host.call("status", {}, { hostId: h.id });
          return { hostId: h.id, name: h.name || h.id, connected, status, error: null };
        } catch (e) {
          return {
            hostId: h.id,
            name: h.name || h.id,
            connected,
            status: null,
            error: e instanceof Error ? e.message : String(e),
          };
        }
      }),
    );
  }

  async function applyAccountUpdate(opts: {
    hostId: string;
    id: string;
    enabled?: boolean;
    label?: string;
    makeNext?: boolean;
    clearQuota?: boolean;
  }): Promise<Map<string, HostStatus>> {
    await loadPolicies();
    const hasEnabledToggle = typeof opts.enabled === "boolean";
    const policyUpdatedAt = hasEnabledToggle ? nextPolicyTimestamp() : undefined;
    const status = await host.call(
      "updateAccount",
      {
        id: opts.id,
        ...(hasEnabledToggle ? { enabled: opts.enabled, pauseReason: null, policyUpdatedAt } : {}),
        ...(opts.label ? { label: opts.label } : {}),
        ...(typeof opts.makeNext === "boolean" ? { makeNext: opts.makeNext } : {}),
        ...(typeof opts.clearQuota === "boolean" ? { clearQuota: opts.clearQuota } : {}),
      },
      { hostId: opts.hostId },
    );

    const overrides = new Map<string, HostStatus>([[opts.hostId, status]]);
    if (hasEnabledToggle) {
      const updatedAccount = status.accounts.find((a) => a.id === opts.id);
      if (opts.enabled === false) {
        try {
          const { threadIds } = await host.call(
            "listAccountThreads",
            { id: opts.id },
            { hostId: opts.hostId },
          );
          await stopRunningBoundThreads(opts.hostId, threadIds);
        } catch {
          // non-fatal
        }
      }
      if (updatedAccount?.email && policyUpdatedAt !== undefined) {
        await saveEmailPolicy(updatedAccount.email, opts.enabled!, null, policyUpdatedAt);
        syncedHostVersions.set(opts.hostId, policyVersion);
        const otherOverrides = await propagatePoliciesToOtherHosts(opts.hostId);
        for (const [otherHostId, otherStatus] of otherOverrides) {
          overrides.set(otherHostId, otherStatus);
        }
      }
    }
    return overrides;
  }

  async function resolveDefaultHostId(explicitHostId?: string): Promise<string> {
    if (explicitHostId) return explicitHostId;
    const entries = await collectHosts();
    const withClaude = entries.find((e) => e.connected && e.status?.claudeFound);
    if (withClaude) return withClaude.hostId;
    const connected = entries.find((e) => e.connected);
    if (!connected) throw new Error("No connected BB host found.");
    return connected.hostId;
  }

  async function loadThreadAccountInfo(threadId: string): Promise<ThreadAccountInfo> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.providerId !== CLAUDE_PROVIDER_ID) {
        return {
          threadId,
          hostId: null,
          accountId: null,
          accountLabel: null,
          accountEmail: null,
          accounts: [],
        };
      }
      const hostId = (await resolveThreadHostId(threadId)) ?? (await resolveDefaultHostId());
      const info = await host.call("getThreadAccount", { threadId }, { hostId });
      return {
        threadId,
        hostId,
        accountId: info.accountId,
        accountLabel: info.accountLabel,
        accountEmail: info.accountEmail,
        accounts: info.accounts,
      };
    } catch {
      return {
        threadId,
        hostId: null,
        accountId: null,
        accountLabel: null,
        accountEmail: null,
        accounts: [],
      };
    }
  }

  bb.rpc.register(rpcContract, {
    async hosts({ hostId }) {
      return { hosts: await collectHosts(hostId) };
    },
    async checkAccounts({ hostId, id }) {
      const status = await host.call("checkAccounts", { ...(id ? { id } : {}) }, { hostId });
      return { hosts: await collectHosts(undefined, new Map([[hostId, status]])) };
    },
    async importCliAccount({ hostId, label }) {
      const status = await host.call("importCliAccount", { ...(label ? { label } : {}) }, { hostId });
      return { hosts: await collectHosts(undefined, new Map([[hostId, status]])) };
    },
    async startLogin({ hostId, id, label }) {
      const status = await host.call(
        "startLogin",
        { ...(id ? { id } : {}), ...(label ? { label } : {}) },
        { hostId },
      );
      return { hosts: await collectHosts(undefined, new Map([[hostId, status]])) };
    },
    async completeLogin({ hostId, sessionId, code }) {
      const status = await host.call(
        "completeLogin",
        { ...(sessionId ? { sessionId } : {}), code },
        { hostId },
      );
      const overrides = new Map<string, HostStatus>([[hostId, status]]);
      // If a previously paused account was just re-authenticated, clear its paused email policy everywhere
      await loadPolicies();
      let syncedAny = false;
      for (const acc of status.accounts) {
        const normalized = normalizeAccountEmail(acc.email);
        if (normalized && acc.enabled && acc.status === "signed_in" && cachedPolicies?.[normalized]?.enabled === false) {
          await saveEmailPolicy(normalized, true, null, nextPolicyTimestamp());
          syncedAny = true;
        }
      }
      if (syncedAny) {
        syncedHostVersions.set(hostId, policyVersion);
        const otherOverrides = await propagatePoliciesToOtherHosts(hostId);
        for (const [otherHostId, otherStatus] of otherOverrides) {
          overrides.set(otherHostId, otherStatus);
        }
      }
      return { hosts: await collectHosts(undefined, overrides) };
    },
    async cancelLogin({ hostId, sessionId }) {
      const status = await host.call(
        "cancelLogin",
        { ...(sessionId ? { sessionId } : {}) },
        { hostId },
      );
      return { hosts: await collectHosts(undefined, new Map([[hostId, status]])) };
    },
    async updateAccount({ hostId, id, enabled, label, makeNext, clearQuota }) {
      const overrides = await applyAccountUpdate({
        hostId,
        id,
        enabled,
        label,
        makeNext,
        clearQuota,
      });
      return { hosts: await collectHosts(undefined, overrides) };
    },
    async removeAccount({ hostId, id }) {
      const status = await host.call("removeAccount", { id }, { hostId });
      return { hosts: await collectHosts(undefined, new Map([[hostId, status]])) };
    },
    async threadAccount({ threadId }) {
      return loadThreadAccountInfo(threadId);
    },
    async switchThreadAccount({ threadId, accountId }) {
      const hostId = (await resolveThreadHostId(threadId)) ?? (await resolveDefaultHostId());
      await host.call("switchThreadAccount", { threadId, accountId }, { hostId });
      // Release running Claude process so next turn starts on the newly chosen account
      try {
        await bb.sdk.threads.stop({ threadId });
      } catch {
        // ignore if idle
      }
      return loadThreadAccountInfo(threadId);
    },
  });

  bb.cli.register({
    name: "claude-pool",
    summary: "Manage the Claude Code account pool and per-thread round-robin rotation",
    commands: [
      {
        name: "status",
        summary: "Show pooled Claude Code accounts and live quotas",
        usage: "bb claude-pool status [--host <id>] [--json]",
      },
      {
        name: "check",
        summary: "Refresh auth status and Anthropic usage quotas across pooled accounts",
        usage: "bb claude-pool check [account-id] [--host <id>] [--json]",
      },
      {
        name: "import",
        summary: "Register the current system ~/.claude login in the pool",
        usage: "bb claude-pool import [--label <name>] [--host <id>] [--json]",
      },
      {
        name: "login",
        summary: "Start Claude OAuth sign-in link for a new or existing isolated account slot",
        usage: "bb claude-pool login [--id <account-id>] [--label <name>] [--host <id>] [--json]",
      },
      {
        name: "code",
        summary: "Complete pending Claude OAuth sign-in with pasted authorization code",
        usage: "bb claude-pool code <code> [--host <id>] [--json]",
      },
      {
        name: "cancel",
        summary: "Cancel a pending Claude OAuth sign-in",
        usage: "bb claude-pool cancel [--host <id>] [--json]",
      },
      {
        name: "next",
        summary: "Make an account next in round-robin rotation",
        usage: "bb claude-pool next <account-id> [--host <id>] [--json]",
      },
      {
        name: "enable",
        summary: "Enable an account in rotation",
        usage: "bb claude-pool enable <account-id> [--host <id>] [--json]",
      },
      {
        name: "disable",
        summary: "Pause an account in rotation",
        usage: "bb claude-pool disable <account-id> [--host <id>] [--json]",
      },
      {
        name: "clear-quota",
        summary: "Clear temporary quota cooldown on an account",
        usage: "bb claude-pool clear-quota <account-id> [--host <id>] [--json]",
      },
      {
        name: "switch",
        summary: "Switch a specific Claude Code thread to another pooled account",
        usage: "bb claude-pool switch <thread-id> <account-id> [--json]",
      },
      {
        name: "remove",
        summary: "Remove an account from the pool",
        usage: "bb claude-pool remove <account-id> [--host <id>] [--json]",
      },
    ],
    async run(argv) {
      const { positionals, flags } = parseCliFlags(argv);
      const sub = positionals[0] || "status";
      const explicitHost = typeof flags.host === "string" ? flags.host : undefined;
      const asJson = Boolean(flags.json);

      const render = (entries: HostEntry[]) => ({
        exitCode: 0,
        stdout: asJson ? JSON.stringify({ hosts: entries }, null, 2) : formatHostStatusText(entries),
      });

      try {
        if (sub === "status" || sub === "list" || sub === "accounts") {
          return render(await collectHosts(explicitHost));
        }

        if (sub === "switch") {
          const threadId = positionals[1];
          const accountId = positionals[2];
          if (!threadId || !accountId) {
            return { exitCode: 1, stderr: "Usage: bb claude-pool switch <thread-id> <account-id>" };
          }
          const hostId = (await resolveThreadHostId(threadId)) ?? (await resolveDefaultHostId(explicitHost));
          await host.call("switchThreadAccount", { threadId, accountId }, { hostId });
          try {
            await bb.sdk.threads.stop({ threadId });
          } catch {
            // ignore
          }
          const info = await loadThreadAccountInfo(threadId);
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify(info, null, 2)
              : `Thread ${threadId} is now pinned to ${info.accountLabel ?? info.accountId} (${info.accountId}).`,
          };
        }

        const hostId = await resolveDefaultHostId(explicitHost);

        if (sub === "check") {
          const id = positionals[1];
          const status = await host.call("checkAccounts", { ...(id ? { id } : {}) }, { hostId });
          return render(await collectHosts(hostId, new Map([[hostId, status]])));
        }

        if (sub === "import") {
          const label = typeof flags.label === "string" ? flags.label : undefined;
          const status = await host.call("importCliAccount", { ...(label ? { label } : {}) }, { hostId });
          return render(await collectHosts(hostId, new Map([[hostId, status]])));
        }

        if (sub === "login") {
          const id = typeof flags.id === "string" ? flags.id : undefined;
          const label = typeof flags.label === "string" ? flags.label : undefined;
          const status = await host.call(
            "startLogin",
            { ...(id ? { id } : {}), ...(label ? { label } : {}) },
            { hostId },
          );
          return render(await collectHosts(hostId, new Map([[hostId, status]])));
        }

        if (sub === "code") {
          const code = positionals[1];
          if (!code) {
            return { exitCode: 1, stderr: "Usage: bb claude-pool code <code> [--host <id>]" };
          }
          const status = await host.call("completeLogin", { code }, { hostId });
          return render(await collectHosts(hostId, new Map([[hostId, status]])));
        }

        if (sub === "cancel") {
          const status = await host.call("cancelLogin", {}, { hostId });
          return render(await collectHosts(hostId, new Map([[hostId, status]])));
        }

        if (sub === "next" || sub === "enable" || sub === "disable" || sub === "clear-quota") {
          const id = positionals[1];
          if (!id) {
            return { exitCode: 1, stderr: `Usage: bb claude-pool ${sub} <account-id> [--host <id>]` };
          }
          const overrides = await applyAccountUpdate({
            hostId,
            id,
            ...(sub === "next" ? { makeNext: true } : {}),
            ...(sub === "enable" ? { enabled: true } : {}),
            ...(sub === "disable" ? { enabled: false } : {}),
            ...(sub === "clear-quota" ? { clearQuota: true } : {}),
          });
          const showAll = (sub === "enable" || sub === "disable") && !explicitHost;
          return render(await collectHosts(showAll ? undefined : hostId, overrides));
        }

        if (sub === "remove") {
          const id = positionals[1];
          if (!id) {
            return { exitCode: 1, stderr: "Usage: bb claude-pool remove <account-id> [--host <id>]" };
          }
          const status = await host.call("removeAccount", { id }, { hostId });
          return render(await collectHosts(hostId, new Map([[hostId, status]])));
        }

        return { exitCode: 1, stderr: `Unknown command: ${sub}` };
      } catch (e) {
        return { exitCode: 1, stderr: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  bb.onDispose(() => {
    threadHostCache.clear();
    activeFailovers.clear();
    syncedHostVersions.clear();
    cachedPolicies = null;
  });
}
