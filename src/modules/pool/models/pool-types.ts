import { createHash } from "node:crypto";
import type { ClaudeAccountView, ClaudeQuotaBucket } from "../../../../contract.js";

export const DEFAULT_SYSTEM_LABEL = "Main account (CLI)";
export const MAX_THREAD_ASSIGNMENTS = 2000;
export const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;
export const KEYCHAIN_SERVICE_PREFIX = "Claude Code-credentials";
export const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";

/**
 * Shared entries symlinked from `~/.claude` into every isolated `CLAUDE_CONFIG_DIR`
 * slot so all accounts share conversation history (`projects/`), settings, skills,
 * plugins, hooks, commands, agents, rules, and `CLAUDE.md`.
 * Credentials (`.credentials.json`, `.claude.json`) are NEVER symlinked.
 */
export const SHARED_CLAUDE_ENTRIES = [
  "projects",
  "settings.json",
  "CLAUDE.md",
  "hooks",
  "plugins",
  "skills",
  "agents",
  "commands",
  "rules",
  ".i-have-adhd-always",
] as const;

export interface StoredAccount {
  id: string;
  label: string;
  enabled: boolean;
  useSystemHome: boolean;
  configDir: string;
  status: "signed_in" | "signed_out" | "unknown";
  email: string | null;
  plan: string | null;
  lastUsedAt: string | null;
  lastCheckedAt: string | null;
  quotaExhaustedUntil: string | null;
  quotaError: string | null;
  policyUpdatedAt?: number | null;
  quotas: ClaudeQuotaBucket[];
}

export interface EmailAccountPolicy {
  email: string;
  enabled: boolean;
  reason: string | null;
  updatedAt: number;
}

export function normalizeAccountEmail(email: string | null | undefined): string | null {
  if (typeof email !== "string") return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

export interface StoredThreadBinding {
  accountId: string;
  assignedAt: string;
  updatedAt: string;
}

export interface PoolState {
  version: 1;
  cursor: number;
  accounts: StoredAccount[];
  threads: Record<string, StoredThreadBinding>;
}

export function createEmptyPoolState(): PoolState {
  return {
    version: 1,
    cursor: 0,
    accounts: [],
    threads: {},
  };
}

/**
 * Computes the macOS Keychain service name Claude Code 2.1.x uses for a config dir:
 * - default `~/.claude` -> `"Claude Code-credentials"`
 * - custom `CLAUDE_CONFIG_DIR` -> `"Claude Code-credentials-" + sha256(NFC(dir)).slice(0, 8)`
 */
export function claudeKeychainService(configDir: string | null): string {
  if (configDir === null) return KEYCHAIN_SERVICE_PREFIX;
  const hash = createHash("sha256")
    .update(configDir.normalize("NFC"))
    .digest("hex")
    .slice(0, 8);
  return `${KEYCHAIN_SERVICE_PREFIX}-${hash}`;
}

/** Strips ANSI CSI and OSC 8 terminal escape sequences from CLI output. */
export function stripTerminalEscapes(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

/** Extracts the Claude OAuth authorization URL from `claude auth login` output. */
export function extractClaudeAuthUrl(rawOutput: string): string | null {
  const clean = stripTerminalEscapes(rawOutput);
  const matches = clean.match(/https:\/\/[^\s"'<>]+/gi);
  if (!matches) return null;
  const preferred = matches.find(
    (u) =>
      u.includes("claude.ai/oauth") ||
      u.includes("claude.com/oauth") ||
      u.includes("console.anthropic.com/oauth") ||
      u.includes("anthropic.com/oauth"),
  );
  return preferred ?? matches[0] ?? null;
}

/** Extracts a raw authorization code or preserves pasted code/callback input cleanly. */
export function normalizeAuthCodeInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
      const url = new URL(trimmed);
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (code && state) return `${code}#${state}`;
      if (code) return code;
    }
  } catch {
    // Keep verbatim if not a valid URL.
  }
  return trimmed;
}

export function isAccountInCooldown(account: StoredAccount, nowMs = Date.now()): boolean {
  if (!account.quotaExhaustedUntil) return false;
  const until = Date.parse(account.quotaExhaustedUntil);
  return Number.isFinite(until) && until > nowMs;
}

export function isAccountEligible(account: StoredAccount, nowMs = Date.now()): boolean {
  return account.enabled && account.status === "signed_in" && !isAccountInCooldown(account, nowMs);
}

/**
 * Picks the next healthy account starting at `state.cursor` (round-robin),
 * optionally excluding a specific account id (used during failover).
 */
export function pickNextAccount(
  state: PoolState,
  opts: { excludeId?: string; nowMs?: number } = {},
): { account: StoredAccount; index: number; nextCursor: number } | null {
  const accounts = state.accounts;
  if (accounts.length === 0) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const start = ((state.cursor % accounts.length) + accounts.length) % accounts.length;

  // Pass 1: enabled, signed in, not in cooldown
  for (let offset = 0; offset < accounts.length; offset += 1) {
    const idx = (start + offset) % accounts.length;
    const acc = accounts[idx]!;
    if (opts.excludeId && acc.id === opts.excludeId) continue;
    if (isAccountEligible(acc, nowMs)) {
      return { account: acc, index: idx, nextCursor: (idx + 1) % accounts.length };
    }
  }

  // Pass 2: enabled & status !== "signed_out" (e.g. "unknown" before first check), not in cooldown
  for (let offset = 0; offset < accounts.length; offset += 1) {
    const idx = (start + offset) % accounts.length;
    const acc = accounts[idx]!;
    if (opts.excludeId && acc.id === opts.excludeId) continue;
    if (acc.enabled && acc.status !== "signed_out" && !isAccountInCooldown(acc, nowMs)) {
      return { account: acc, index: idx, nextCursor: (idx + 1) % accounts.length };
    }
  }

  // Pass 3: if all enabled signed-in accounts are in cooldown, pick the one whose cooldown expires earliest
  let earliest: { account: StoredAccount; index: number; untilMs: number } | null = null;
  for (let offset = 0; offset < accounts.length; offset += 1) {
    const idx = (start + offset) % accounts.length;
    const acc = accounts[idx]!;
    if (opts.excludeId && acc.id === opts.excludeId) continue;
    if (!acc.enabled || acc.status === "signed_out") continue;
    const untilMs = acc.quotaExhaustedUntil ? Date.parse(acc.quotaExhaustedUntil) : 0;
    const score = Number.isFinite(untilMs) ? untilMs : Number.MAX_SAFE_INTEGER;
    if (!earliest || score < earliest.untilMs) {
      earliest = { account: acc, index: idx, untilMs: score };
    }
  }
  if (earliest) {
    return {
      account: earliest.account,
      index: earliest.index,
      nextCursor: (earliest.index + 1) % accounts.length,
    };
  }

  return null;
}

/**
 * Determines which account will be used for the next newly created thread.
 */
export function peekNextAccountId(state: PoolState, nowMs = Date.now()): string | null {
  return pickNextAccount(state, { nowMs })?.account.id ?? null;
}

/**
 * Generates the next sequential account id (`account-1`, `account-2`, ...).
 */
export function nextAccountId(accounts: readonly StoredAccount[]): string {
  const used = new Set(accounts.map((a) => a.id));
  for (let n = 1; n <= accounts.length + 100; n += 1) {
    const id = `account-${n}`;
    if (!used.has(id)) return id;
  }
  return `account-${Date.now()}`;
}

/**
 * Keeps thread bindings bounded to `MAX_THREAD_ASSIGNMENTS` most recently updated entries.
 */
export function pruneThreadBindings(
  threads: Record<string, StoredThreadBinding>,
  limit = MAX_THREAD_ASSIGNMENTS,
): Record<string, StoredThreadBinding> {
  const entries = Object.entries(threads);
  if (entries.length <= limit) return threads;
  entries.sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt));
  return Object.fromEntries(entries.slice(0, limit));
}

/**
 * Converts stored accounts to view objects with per-account thread counts and next-in-rotation flag.
 */
export function toAccountViews(state: PoolState, nowMs = Date.now()): ClaudeAccountView[] {
  const counts = new Map<string, number>();
  for (const binding of Object.values(state.threads)) {
    counts.set(binding.accountId, (counts.get(binding.accountId) ?? 0) + 1);
  }
  const nextId = peekNextAccountId(state, nowMs);
  return state.accounts.map((acc) => ({
    ...acc,
    assignedThreads: counts.get(acc.id) ?? 0,
    isNextInRotation: acc.id === nextId,
  }));
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeIso(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export interface ParsedAnthropicUsage {
  quotas: ClaudeQuotaBucket[];
  exhaustedUntil: string | null;
  exhaustedReason: string | null;
}

/**
 * Parses `GET https://api.anthropic.com/api/oauth/usage` responses (both the modern
 * `limits[]` array format and legacy `five_hour` / `seven_day` object fields).
 */
export function parseAnthropicUsage(payload: unknown): ParsedAnthropicUsage {
  if (!payload || typeof payload !== "object") {
    return { quotas: [], exhaustedUntil: null, exhaustedReason: null };
  }
  const raw = payload as Record<string, unknown>;
  const quotas: ClaudeQuotaBucket[] = [];

  const fiveHourObj =
    raw["five_hour"] && typeof raw["five_hour"] === "object"
      ? (raw["five_hour"] as Record<string, unknown>)
      : null;
  const sevenDayObj =
    raw["seven_day"] && typeof raw["seven_day"] === "object"
      ? (raw["seven_day"] as Record<string, unknown>)
      : null;

  const fiveHourLocked = typeof fiveHourObj?.["locked_reason"] === "string" && fiveHourObj["locked_reason"].length > 0;
  const sevenDayLocked = typeof sevenDayObj?.["locked_reason"] === "string" && sevenDayObj["locked_reason"].length > 0;

  const limits = Array.isArray(raw["limits"]) ? raw["limits"] : [];
  let sawSession = false;
  let sawWeekly = false;

  for (const entry of limits) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const kind = typeof item["kind"] === "string" ? item["kind"] : "";
    const rawPct =
      typeof item["percent"] === "number"
        ? item["percent"]
        : typeof item["percent_precise"] === "number"
          ? item["percent_precise"]
          : null;
    if (rawPct === null || !Number.isFinite(rawPct)) continue;
    const usedPct = clampPct(rawPct);
    const remainingPct = clampPct(100 - usedPct);
    const resetsAt = normalizeIso(item["resets_at"]);

    if (kind === "session") {
      sawSession = true;
      quotas.push({
        group: "Claude",
        window: "5h",
        usedPct,
        remainingPct,
        resetsAt,
        locked: fiveHourLocked,
      });
    } else if (kind === "weekly_all") {
      sawWeekly = true;
      quotas.push({
        group: "Claude",
        window: "Weekly",
        usedPct,
        remainingPct,
        resetsAt,
        locked: sevenDayLocked,
      });
    } else if (kind === "weekly_scoped") {
      const scope =
        item["scope"] && typeof item["scope"] === "object"
          ? (item["scope"] as Record<string, unknown>)
          : null;
      const model =
        scope?.["model"] && typeof scope["model"] === "object"
          ? (scope["model"] as Record<string, unknown>)
          : null;
      const modelName = typeof model?.["display_name"] === "string" ? model["display_name"].trim() : "";
      if (!modelName) continue;
      // Avoid duplicates for same model (keep highest usage)
      const existing = quotas.find(
        (q) => q.window === "Weekly" && q.group.toLowerCase() === modelName.toLowerCase(),
      );
      if (existing) {
        if (usedPct > existing.usedPct) {
          existing.usedPct = usedPct;
          existing.remainingPct = remainingPct;
          existing.resetsAt = resetsAt;
        }
      } else {
        quotas.push({
          group: modelName,
          window: "Weekly",
          usedPct,
          remainingPct,
          resetsAt,
          locked: false,
        });
      }
    }
  }

  // Fallback to top-level buckets if `limits[]` did not carry them
  if (!sawSession && fiveHourObj && typeof fiveHourObj["utilization"] === "number") {
    const usedPct = clampPct(fiveHourObj["utilization"]);
    quotas.push({
      group: "Claude",
      window: "5h",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: normalizeIso(fiveHourObj["resets_at"]),
      locked: fiveHourLocked,
    });
  }
  if (!sawWeekly && sevenDayObj && typeof sevenDayObj["utilization"] === "number") {
    const usedPct = clampPct(sevenDayObj["utilization"]);
    quotas.push({
      group: "Claude",
      window: "Weekly",
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: normalizeIso(sevenDayObj["resets_at"]),
      locked: sevenDayLocked,
    });
  }

  // Determine whether any primary account-wide window (5h or Weekly Claude) is exhausted/locked
  let exhaustedUntil: string | null = null;
  let exhaustedReason: string | null = null;
  for (const q of quotas) {
    if (q.group !== "Claude") continue;
    if (q.locked || q.usedPct >= 100) {
      const reason = q.locked
        ? `${q.window} window locked`
        : `${q.window} limit reached (100%)`;
      if (!exhaustedReason) exhaustedReason = reason;
      if (q.resetsAt) {
        if (!exhaustedUntil || Date.parse(q.resetsAt) > Date.parse(exhaustedUntil)) {
          exhaustedUntil = q.resetsAt;
        }
      }
    }
  }
  if (exhaustedReason && !exhaustedUntil) {
    exhaustedUntil = new Date(Date.now() + DEFAULT_COOLDOWN_MS).toISOString();
  }

  return { quotas, exhaustedUntil, exhaustedReason };
}

/**
 * Classifies whether a BB `turn.failed` event warrants failing over to another Claude account,
 * and whether the failing account should be permanently paused (auth/billing/subscription)
 * rather than put on a temporary 30-minute cooldown (rate limits).
 */
export function classifyFailoverReason(input: {
  errorCategory?: string | null;
  httpStatusCode?: number | null;
  providerCode?: string | null;
  rateLimitStatus?: string | null;
  rateLimitReachedReason?: string | null;
}): { shouldFailover: boolean; shouldPause: boolean; reason: string; isAuthError: boolean } {
  const cat = input.errorCategory ?? "";
  const status = input.httpStatusCode ?? null;
  const rlStatus = input.rateLimitStatus ?? "";
  const providerCode = (input.providerCode ?? "").trim();
  const providerCodeLower = providerCode.toLowerCase();

  if (cat === "rate-limit" || status === 429 || rlStatus === "blocked") {
    const detail = input.rateLimitReachedReason || providerCode || "rate limit";
    return {
      shouldFailover: true,
      shouldPause: false,
      reason: `Claude quota limit (${detail})`,
      isAuthError: false,
    };
  }
  if (cat === "budget-exceeded" || cat === "billing") {
    return {
      shouldFailover: true,
      shouldPause: true,
      reason: `Claude billing/subscription error (${providerCode || cat})`,
      isAuthError: false,
    };
  }
  const isOauthForbidden =
    status === 403 &&
    (providerCodeLower.includes("oauth") ||
      providerCodeLower.includes("billing") ||
      providerCodeLower.includes("subscription") ||
      providerCodeLower.includes("organization"));
  if (cat === "unauthorized" || status === 401 || isOauthForbidden) {
    const detail = providerCode || (status ? String(status) : "401");
    return {
      shouldFailover: true,
      shouldPause: true,
      reason: `Claude subscription/auth error (${detail})`,
      isAuthError: true,
    };
  }
  return { shouldFailover: false, shouldPause: false, reason: "", isAuthError: false };
}
