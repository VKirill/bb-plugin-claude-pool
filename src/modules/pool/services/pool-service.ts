import type {
  FailoverResult,
  HostStatus,
  ResolvedThreadEnv,
} from "../../../../contract.js";
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_SYSTEM_LABEL,
  isAccountEligible,
  nextAccountId,
  normalizeAccountEmail,
  pickNextAccount,
  pruneThreadBindings,
  toAccountViews,
  type EmailAccountPolicy,
  type PoolState,
  type StoredAccount,
} from "../models/pool-types.ts";
import { PoolStore, type PoolStoreOptions } from "../repositories/pool-store.ts";
import { CredentialsService, type CredentialsServiceOptions } from "./credentials-service.ts";
import { LoginService } from "./login-service.ts";

export interface ClaudePoolServiceOptions {
  store?: PoolStore;
  credentials?: CredentialsService;
  login?: LoginService;
  storeOptions?: PoolStoreOptions;
  credentialsOptions?: CredentialsServiceOptions;
  now?: () => number;
}

export class ClaudePoolService {
  readonly store: PoolStore;
  readonly credentials: CredentialsService;
  readonly login: LoginService;
  private readonly now: () => number;
  private autoImportAttempted = false;

  constructor(opts: ClaudePoolServiceOptions = {}) {
    this.store = opts.store ?? new PoolStore(opts.storeOptions);
    this.credentials = opts.credentials ?? new CredentialsService(opts.credentialsOptions);
    this.login = opts.login ?? new LoginService();
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Auto-imports the machine's existing system `~/.claude` login on first sight
   * if the pool is empty and Claude Code is already signed in.
   */
  private async maybeAutoImportSystemAccount(state: PoolState): Promise<PoolState> {
    if (this.autoImportAttempted || state.accounts.length > 0) return state;
    this.autoImportAttempted = true;
    const claudePath = this.credentials.findClaudeBinary();
    if (!claudePath) return state;
    const auth = await this.credentials.readAuthStatus(claudePath, null);
    if (!auth.loggedIn) return state;

    const usage = await this.credentials.fetchUsage(null);
    const nowIso = new Date(this.now()).toISOString();
    const account: StoredAccount = {
      id: "account-1",
      label: DEFAULT_SYSTEM_LABEL,
      enabled: true,
      useSystemHome: true,
      configDir: this.store.systemClaudeDir,
      status: "signed_in",
      email: auth.email,
      plan: auth.plan,
      lastUsedAt: null,
      lastCheckedAt: nowIso,
      quotaExhaustedUntil: usage?.exhaustedUntil ?? null,
      quotaError: usage?.exhaustedReason ?? null,
      quotas: usage?.quotas ?? [],
    };
    state.accounts.push(account);
    this.store.save(state);
    return state;
  }

  async getStatus(): Promise<HostStatus> {
    let state = this.store.load();
    state = await this.maybeAutoImportSystemAccount(state);
    return this.buildStatus(state);
  }

  private buildStatus(state: PoolState): HostStatus {
    const claudePath = this.credentials.findClaudeBinary();
    const nowMs = this.now();
    const problems: string[] = [];
    if (!claudePath) {
      problems.push("Claude Code CLI (`claude`) was not found on this machine.");
    }
    return {
      platform: this.store.platform,
      claudeFound: Boolean(claudePath),
      claudePath,
      poolDir: this.store.poolDir,
      cursor: state.cursor,
      totalAssignedThreads: Object.keys(state.threads).length,
      accounts: toAccountViews(state, nowMs),
      pendingLogin: this.login.getPending(),
      problems,
    };
  }

  private threadIdsForAccount(state: PoolState, accountId: string): string[] {
    const ids: string[] = [];
    for (const [threadId, binding] of Object.entries(state.threads)) {
      if (binding.accountId === accountId) {
        ids.push(threadId);
      }
    }
    return ids;
  }

  private applyEmailPoliciesInState(
    state: PoolState,
    policies?: readonly EmailAccountPolicy[],
  ): { changed: boolean; pausedAccountIds: string[] } {
    if (!policies || policies.length === 0) {
      return { changed: false, pausedAccountIds: [] };
    }
    const byEmail = new Map<string, EmailAccountPolicy>();
    for (const policy of policies) {
      const normalized = normalizeAccountEmail(policy.email);
      if (!normalized) continue;
      const existing = byEmail.get(normalized);
      if (!existing || policy.updatedAt >= existing.updatedAt) {
        byEmail.set(normalized, { ...policy, email: normalized });
      }
    }
    if (byEmail.size === 0) {
      return { changed: false, pausedAccountIds: [] };
    }

    let changed = false;
    const pausedAccountIds: string[] = [];
    for (const acc of state.accounts) {
      const email = normalizeAccountEmail(acc.email);
      if (!email) continue;
      const policy = byEmail.get(email);
      if (!policy) continue;
      const currentAppliedAt = typeof acc.policyUpdatedAt === "number" ? acc.policyUpdatedAt : 0;
      if (policy.updatedAt <= currentAppliedAt) continue;

      acc.enabled = policy.enabled;
      acc.policyUpdatedAt = policy.updatedAt;
      acc.quotaExhaustedUntil = null;
      acc.quotaError = policy.enabled ? null : (policy.reason ?? null);
      if (!policy.enabled) {
        pausedAccountIds.push(acc.id);
      }
      changed = true;
    }

    return { changed, pausedAccountIds };
  }

  /**
   * Resolves which pooled account a `claude-code` thread should run on:
   * - Existing thread: stays pinned to its account while healthy (preserves prompt cache).
   * - New thread: takes the next healthy account in round-robin order and pins to it.
   * - `threadId === null` (model listing): peeks next healthy account without mutating bindings.
   */
  async resolveThreadAccount(
    threadId: string | null,
    emailPolicies?: readonly EmailAccountPolicy[],
  ): Promise<ResolvedThreadEnv> {
    let state = this.store.load();
    state = await this.maybeAutoImportSystemAccount(state);
    const applied = this.applyEmailPoliciesInState(state, emailPolicies);
    if (applied.changed) {
      this.store.save(state);
    }
    if (state.accounts.length === 0) {
      return {
        accountId: null,
        accountLabel: null,
        accountEmail: null,
        configDir: null,
        useSystemHome: true,
        newlyAssigned: false,
      };
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    if (threadId === null) {
      const picked = pickNextAccount(state, { nowMs });
      if (!picked) {
        return {
          accountId: null,
          accountLabel: null,
          accountEmail: null,
          configDir: null,
          useSystemHome: true,
          newlyAssigned: false,
        };
      }
      if (!picked.account.useSystemHome) {
        this.store.prepareIsolatedSlot(picked.account.configDir);
      }
      return {
        accountId: picked.account.id,
        accountLabel: picked.account.label,
        accountEmail: picked.account.email,
        configDir: picked.account.configDir,
        useSystemHome: picked.account.useSystemHome,
        newlyAssigned: false,
      };
    }

    const existingBinding = state.threads[threadId];
    if (existingBinding) {
      const pinned = state.accounts.find((a) => a.id === existingBinding.accountId);
      if (pinned && isAccountEligible(pinned, nowMs)) {
        pinned.lastUsedAt = nowIso;
        existingBinding.updatedAt = nowIso;
        if (!pinned.useSystemHome) {
          this.store.prepareIsolatedSlot(pinned.configDir);
        }
        this.store.save(state);
        return {
          accountId: pinned.id,
          accountLabel: pinned.label,
          accountEmail: pinned.email,
          configDir: pinned.configDir,
          useSystemHome: pinned.useSystemHome,
          newlyAssigned: false,
        };
      }
      // Pinned account is disabled, signed out, or in cooldown — try to move to a healthy account
      const fallback = pickNextAccount(state, { excludeId: pinned?.id, nowMs });
      if (fallback) {
        state.cursor = fallback.nextCursor;
        fallback.account.lastUsedAt = nowIso;
        state.threads[threadId] = {
          accountId: fallback.account.id,
          assignedAt: existingBinding.assignedAt,
          updatedAt: nowIso,
        };
        if (!fallback.account.useSystemHome) {
          this.store.prepareIsolatedSlot(fallback.account.configDir);
        }
        this.store.save(state);
        return {
          accountId: fallback.account.id,
          accountLabel: fallback.account.label,
          accountEmail: fallback.account.email,
          configDir: fallback.account.configDir,
          useSystemHome: fallback.account.useSystemHome,
          newlyAssigned: true,
        };
      }
      // No other healthy account — keep existing binding if still enabled
      if (pinned && pinned.enabled && pinned.status !== "signed_out") {
        if (!pinned.useSystemHome) {
          this.store.prepareIsolatedSlot(pinned.configDir);
        }
        return {
          accountId: pinned.id,
          accountLabel: pinned.label,
          accountEmail: pinned.email,
          configDir: pinned.configDir,
          useSystemHome: pinned.useSystemHome,
          newlyAssigned: false,
        };
      }
    }

    // New thread: assign next account in round-robin rotation
    const picked = pickNextAccount(state, { nowMs });
    if (!picked) {
      return {
        accountId: null,
        accountLabel: null,
        accountEmail: null,
        configDir: null,
        useSystemHome: true,
        newlyAssigned: false,
      };
    }

    state.cursor = picked.nextCursor;
    picked.account.lastUsedAt = nowIso;
    state.threads[threadId] = {
      accountId: picked.account.id,
      assignedAt: nowIso,
      updatedAt: nowIso,
    };
    state.threads = pruneThreadBindings(state.threads);
    if (!picked.account.useSystemHome) {
      this.store.prepareIsolatedSlot(picked.account.configDir);
    }
    this.store.save(state);

    return {
      accountId: picked.account.id,
      accountLabel: picked.account.label,
      accountEmail: picked.account.email,
      configDir: picked.account.configDir,
      useSystemHome: picked.account.useSystemHome,
      newlyAssigned: true,
    };
  }

  /**
   * Marks the thread's current account on quota cooldown (or pauses it on auth/billing errors)
   * and switches the thread to the next healthy account in the pool.
   */
  async failoverThread(opts: {
    threadId: string;
    reason: string;
    retryAtMs?: number | null;
    pauseAccount?: boolean;
    policyUpdatedAt?: number;
  }): Promise<FailoverResult> {
    const state = this.store.load();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const binding = state.threads[opts.threadId];
    const currentId = binding?.accountId ?? null;
    const current = currentId ? state.accounts.find((a) => a.id === currentId) : null;
    const pausedAccount = Boolean(current && opts.pauseAccount);

    if (current) {
      if (opts.pauseAccount) {
        current.enabled = false;
        current.quotaExhaustedUntil = null;
        current.quotaError = opts.reason;
        current.policyUpdatedAt = opts.policyUpdatedAt ?? nowMs;
      } else {
        const untilMs =
          opts.retryAtMs && Number.isFinite(opts.retryAtMs) && opts.retryAtMs > nowMs
            ? opts.retryAtMs
            : nowMs + DEFAULT_COOLDOWN_MS;
        current.quotaExhaustedUntil = new Date(untilMs).toISOString();
        current.quotaError = opts.reason;
      }
    }

    const boundThreadIds =
      current && pausedAccount
        ? this.threadIdsForAccount(state, current.id).filter((id) => id !== opts.threadId)
        : [];

    const next = pickNextAccount(state, { excludeId: current?.id, nowMs });
    if (!next || next.account.id === current?.id) {
      this.store.save(state);
      return {
        switched: false,
        previousAccountId: current?.id ?? null,
        previousAccountEmail: current?.email ?? null,
        pausedAccount,
        boundThreadIds,
        nextAccountId: null,
        nextAccountLabel: null,
        reason: "No other healthy Claude account available for failover.",
      };
    }

    state.cursor = next.nextCursor;
    next.account.lastUsedAt = nowIso;
    state.threads[opts.threadId] = {
      accountId: next.account.id,
      assignedAt: binding?.assignedAt ?? nowIso,
      updatedAt: nowIso,
    };
    state.threads = pruneThreadBindings(state.threads);
    if (!next.account.useSystemHome) {
      this.store.prepareIsolatedSlot(next.account.configDir);
    }
    this.store.save(state);

    return {
      switched: true,
      previousAccountId: current?.id ?? null,
      previousAccountEmail: current?.email ?? null,
      pausedAccount,
      boundThreadIds,
      nextAccountId: next.account.id,
      nextAccountLabel: next.account.label,
      reason: `Switched from ${current?.label ?? "previous account"} to ${next.account.label}: ${opts.reason}`,
    };
  }

  /**
   * Manually pins an existing thread to a specific account in the pool.
   */
  async switchThreadAccount(threadId: string, accountId: string): Promise<ResolvedThreadEnv> {
    const state = this.store.load();
    const target = state.accounts.find((a) => a.id === accountId);
    if (!target) {
      throw new Error(`Account "${accountId}" not found in Claude pool.`);
    }
    const nowIso = new Date(this.now()).toISOString();
    const prev = state.threads[threadId];
    state.threads[threadId] = {
      accountId: target.id,
      assignedAt: prev?.assignedAt ?? nowIso,
      updatedAt: nowIso,
    };
    state.threads = pruneThreadBindings(state.threads);
    target.lastUsedAt = nowIso;
    if (!target.useSystemHome) {
      this.store.prepareIsolatedSlot(target.configDir);
    }
    this.store.save(state);
    return {
      accountId: target.id,
      accountLabel: target.label,
      accountEmail: target.email,
      configDir: target.configDir,
      useSystemHome: target.useSystemHome,
      newlyAssigned: true,
    };
  }

  getThreadAccount(threadId: string): {
    accountId: string | null;
    accountLabel: string | null;
    accountEmail: string | null;
    accounts: ReturnType<typeof toAccountViews>;
  } {
    const state = this.store.load();
    const binding = state.threads[threadId];
    const acc = binding ? state.accounts.find((a) => a.id === binding.accountId) : null;
    return {
      accountId: acc?.id ?? null,
      accountLabel: acc?.label ?? null,
      accountEmail: acc?.email ?? null,
      accounts: toAccountViews(state, this.now()),
    };
  }

  async importCliAccount(opts: { label?: string } = {}): Promise<HostStatus> {
    const state = this.store.load();
    const claudePath = this.credentials.findClaudeBinary();
    if (!claudePath) {
      throw new Error("Claude Code CLI (`claude`) is not installed on this machine.");
    }

    const existing = state.accounts.find((a) => a.useSystemHome);
    if (existing) {
      if (opts.label?.trim()) existing.label = opts.label.trim();
      await this.refreshSingleAccount(claudePath, existing);
      this.store.save(state);
      return this.buildStatus(state);
    }

    const account: StoredAccount = {
      id: nextAccountId(state.accounts),
      label: opts.label?.trim() || DEFAULT_SYSTEM_LABEL,
      enabled: true,
      useSystemHome: true,
      configDir: this.store.systemClaudeDir,
      status: "unknown",
      email: null,
      plan: null,
      lastUsedAt: null,
      lastCheckedAt: null,
      quotaExhaustedUntil: null,
      quotaError: null,
      quotas: [],
    };
    await this.refreshSingleAccount(claudePath, account);
    state.accounts.push(account);
    this.store.save(state);
    return this.buildStatus(state);
  }

  async checkAccounts(id?: string): Promise<HostStatus> {
    let state = this.store.load();
    state = await this.maybeAutoImportSystemAccount(state);
    const claudePath = this.credentials.findClaudeBinary();
    if (!claudePath) return this.buildStatus(state);

    const targets = id ? state.accounts.filter((a) => a.id === id) : state.accounts;
    await Promise.all(targets.map((acc) => this.refreshSingleAccount(claudePath, acc)));
    this.store.save(state);
    return this.buildStatus(state);
  }

  private async refreshSingleAccount(claudePath: string, acc: StoredAccount): Promise<void> {
    if (!acc.useSystemHome) {
      this.store.prepareIsolatedSlot(acc.configDir);
    }
    const configDir = acc.useSystemHome ? null : acc.configDir;
    const auth = await this.credentials.readAuthStatus(claudePath, configDir);
    acc.status = auth.loggedIn ? "signed_in" : "signed_out";
    if (auth.email) acc.email = auth.email;
    if (auth.plan) acc.plan = auth.plan;
    acc.lastCheckedAt = new Date(this.now()).toISOString();

    if (auth.loggedIn) {
      const usage = await this.credentials.fetchUsage(configDir);
      if (usage) {
        acc.quotas = usage.quotas;
        if (usage.exhaustedUntil) {
          acc.quotaExhaustedUntil = usage.exhaustedUntil;
          acc.quotaError = usage.exhaustedReason;
        } else if (acc.quotaExhaustedUntil && Date.parse(acc.quotaExhaustedUntil) <= this.now()) {
          acc.quotaExhaustedUntil = null;
          acc.quotaError = null;
        } else if (
          acc.enabled &&
          usage.quotas.length > 0 &&
          usage.quotas.every((q) => q.group !== "Claude" || (!q.locked && q.usedPct < 100))
        ) {
          // Verified live healthy windows -> clear stale cooldown
          acc.quotaExhaustedUntil = null;
          acc.quotaError = null;
        }
      }
    }
  }

  async startLogin(opts: {
    id?: string;
    label?: string;
    retainWorker?: () => () => void;
  }): Promise<HostStatus> {
    const claudePath = this.credentials.findClaudeBinary();
    if (!claudePath) {
      throw new Error("Claude Code CLI (`claude`) is not installed on this machine.");
    }

    const state = this.store.load();
    let account: StoredAccount | undefined;

    if (opts.id) {
      account = state.accounts.find((a) => a.id === opts.id);
      if (!account) throw new Error(`Account "${opts.id}" not found.`);
      if (account.useSystemHome) {
        throw new Error("Re-login via isolated slot is only for extra accounts. Run `claude auth login` for the system account.");
      }
      if (opts.label?.trim()) account.label = opts.label.trim();
    } else {
      const id = nextAccountId(state.accounts);
      const configDir = this.store.slotDir(id);
      account = {
        id,
        label: opts.label?.trim() || `Claude ${state.accounts.length + 1}`,
        enabled: true,
        useSystemHome: false,
        configDir,
        status: "signed_out",
        email: null,
        plan: null,
        lastUsedAt: null,
        lastCheckedAt: null,
        quotaExhaustedUntil: null,
        quotaError: null,
        quotas: [],
      };
      state.accounts.push(account);
    }

    this.store.prepareIsolatedSlot(account.configDir);
    this.store.save(state);

    const accountId = account.id;
    await this.login.start({
      claudePath,
      accountId,
      label: account.label,
      configDir: account.configDir,
      platform: this.store.platform,
      retainWorker: opts.retainWorker,
      onFinished: (finishedId, success) => {
        if (success) {
          void this.checkAccounts(finishedId).catch(() => {});
        }
      },
    });

    return this.buildStatus(this.store.load());
  }

  async completeLogin(opts: { sessionId?: string; code: string }): Promise<HostStatus> {
    const result = await this.login.complete(opts);
    if (!result.ok) {
      throw new Error(result.message);
    }
    await this.checkAccounts(result.accountId);
    const state = this.store.load();
    const acc = state.accounts.find((a) => a.id === result.accountId);
    if (acc && acc.status === "signed_in") {
      acc.enabled = true;
      acc.quotaExhaustedUntil = null;
      acc.quotaError = null;
      acc.policyUpdatedAt = this.now();
      this.store.save(state);
    }
    return this.buildStatus(state);
  }

  cancelLogin(opts: { sessionId?: string } = {}): HostStatus {
    this.login.cancel(opts.sessionId);
    return this.buildStatus(this.store.load());
  }

  updateAccount(opts: {
    id: string;
    enabled?: boolean;
    label?: string;
    makeNext?: boolean;
    clearQuota?: boolean;
    pauseReason?: string | null;
    policyUpdatedAt?: number;
  }): HostStatus {
    const state = this.store.load();
    const index = state.accounts.findIndex((a) => a.id === opts.id);
    if (index < 0) throw new Error(`Account "${opts.id}" not found.`);
    const acc = state.accounts[index]!;

    if (typeof opts.enabled === "boolean") {
      acc.enabled = opts.enabled;
      acc.policyUpdatedAt = opts.policyUpdatedAt ?? this.now();
      acc.quotaExhaustedUntil = null;
      if (opts.enabled) {
        acc.quotaError = null;
      } else if (opts.pauseReason !== undefined) {
        acc.quotaError = opts.pauseReason;
      }
    }
    if (opts.label?.trim()) acc.label = opts.label.trim();
    if (opts.clearQuota) {
      acc.quotaExhaustedUntil = null;
      acc.quotaError = null;
    }
    if (opts.makeNext) {
      state.cursor = index;
    }

    this.store.save(state);
    return this.buildStatus(state);
  }

  async applyEmailPolicies(policies: readonly EmailAccountPolicy[]): Promise<{
    status: HostStatus;
    pausedThreadIds: string[];
  }> {
    let state = this.store.load();
    state = await this.maybeAutoImportSystemAccount(state);
    const { changed, pausedAccountIds } = this.applyEmailPoliciesInState(state, policies);
    if (changed) {
      this.store.save(state);
    }
    const pausedThreadIds: string[] = [];
    for (const accountId of pausedAccountIds) {
      pausedThreadIds.push(...this.threadIdsForAccount(state, accountId));
    }
    return {
      status: this.buildStatus(state),
      pausedThreadIds,
    };
  }

  listAccountThreads(id: string): { threadIds: string[]; email: string | null } {
    const state = this.store.load();
    const acc = state.accounts.find((a) => a.id === id);
    return {
      threadIds: this.threadIdsForAccount(state, id),
      email: acc?.email ?? null,
    };
  }

  async removeAccount(id: string): Promise<HostStatus> {
    const state = this.store.load();
    const index = state.accounts.findIndex((a) => a.id === id);
    if (index < 0) throw new Error(`Account "${id}" not found.`);
    const [removed] = state.accounts.splice(index, 1);

    // Clean up thread bindings pointing to removed account
    for (const [threadId, binding] of Object.entries(state.threads)) {
      if (binding.accountId === id) {
        delete state.threads[threadId];
      }
    }
    if (state.accounts.length === 0) {
      state.cursor = 0;
    } else if (state.cursor >= state.accounts.length) {
      state.cursor = state.cursor % state.accounts.length;
    }

    this.store.save(state);

    if (removed && !removed.useSystemHome) {
      this.store.removeIsolatedSlot(removed.configDir);
      await this.credentials.deleteIsolatedKeychainEntry(removed.configDir);
    }

    return this.buildStatus(state);
  }

  dispose(): void {
    this.login.dispose();
  }
}
