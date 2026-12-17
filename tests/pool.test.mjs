import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  claudeKeychainService,
  classifyFailoverReason,
  createEmptyPoolState,
  extractClaudeAuthUrl,
  normalizeAuthCodeInput,
  parseAnthropicUsage,
  pickNextAccount,
  pruneThreadBindings,
  stripTerminalEscapes,
} from "../src/modules/pool/models/pool-types.ts";
import { PoolStore } from "../src/modules/pool/repositories/pool-store.ts";
import { ClaudePoolService } from "../src/modules/pool/services/pool-service.ts";
import { CredentialsService } from "../src/modules/pool/services/credentials-service.ts";

function makeAccount(overrides = {}) {
  return {
    id: "account-1",
    label: "Account 1",
    enabled: true,
    useSystemHome: false,
    configDir: "/tmp/slot-1",
    status: "signed_in",
    email: "a1@example.com",
    plan: "max_20x",
    lastUsedAt: null,
    lastCheckedAt: null,
    quotaExhaustedUntil: null,
    quotaError: null,
    quotas: [],
    ...overrides,
  };
}

test("claudeKeychainService returns default service for null and hashed service for custom dir", () => {
  assert.equal(claudeKeychainService(null), "Claude Code-credentials");
  const custom = claudeKeychainService("/Users/test/.claude-pool/accounts/account-2");
  assert.match(custom, /^Claude Code-credentials-[0-9a-f]{8}$/);
  assert.notEqual(
    claudeKeychainService("/Users/test/.claude-pool/accounts/account-2"),
    claudeKeychainService("/Users/test/.claude-pool/accounts/account-3"),
  );
});

test("extractClaudeAuthUrl strips ANSI/OSC escapes and extracts Claude OAuth URL", () => {
  const raw =
    "\u001b[32mOpening browser to sign in…\u001b[0m\n" +
    "If the browser didn't open, visit:\n" +
    "\u001b]8;;https://claude.ai/oauth/authorize?abc=123\u0007https://claude.ai/oauth/authorize?abc=123\u001b]8;;\u0007\n" +
    "Paste code here if prompted > ";
  assert.equal(stripTerminalEscapes("\u001b[31mhello\u001b[0m"), "hello");
  assert.equal(extractClaudeAuthUrl(raw), "https://claude.ai/oauth/authorize?abc=123");
});

test("normalizeAuthCodeInput supports raw code and callback URLs", () => {
  assert.equal(normalizeAuthCodeInput("  abc123#state456  "), "abc123#state456");
  assert.equal(
    normalizeAuthCodeInput("https://console.anthropic.com/oauth/code/callback?code=mycode&state=mystate"),
    "mycode#mystate",
  );
  assert.equal(
    normalizeAuthCodeInput("http://localhost:54321/callback?code=onlycode"),
    "onlycode",
  );
});

test("pickNextAccount rotates round-robin across healthy accounts and skips paused/cooldown accounts", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const state = createEmptyPoolState();
  state.accounts = [
    makeAccount({ id: "account-1", label: "A1" }),
    makeAccount({ id: "account-2", label: "A2" }),
    makeAccount({ id: "account-3", label: "A3", enabled: false }),
  ];

  const p1 = pickNextAccount(state, { nowMs: now });
  assert.equal(p1?.account.id, "account-1");
  state.cursor = p1.nextCursor;

  const p2 = pickNextAccount(state, { nowMs: now });
  assert.equal(p2?.account.id, "account-2");
  state.cursor = p2.nextCursor;

  const p3 = pickNextAccount(state, { nowMs: now });
  assert.equal(p3?.account.id, "account-1");

  state.accounts[0].quotaExhaustedUntil = new Date(now + 60_000).toISOString();
  const p4 = pickNextAccount(state, { nowMs: now });
  assert.equal(p4?.account.id, "account-2");

  state.accounts[1].quotaExhaustedUntil = new Date(now + 120_000).toISOString();
  const p5 = pickNextAccount(state, { nowMs: now });
  assert.equal(p5?.account.id, "account-1");
});

test("parseAnthropicUsage parses limits[] format, model scopes, and exhaustion", () => {
  const payload = {
    five_hour: null,
    seven_day: {
      utilization: 33.0,
      resets_at: "2026-12-13T03:00:00+00:00",
      locked_reason: null,
    },
    limits: [
      { kind: "weekly_all", percent: 33, resets_at: "2026-12-13T03:00:00+00:00" },
      {
        kind: "weekly_scoped",
        percent: 17,
        resets_at: "2026-12-13T03:00:00+00:00",
        scope: { model: { display_name: "Sonnet" } },
      },
    ],
  };

  const parsed = parseAnthropicUsage(payload);
  assert.equal(parsed.exhaustedUntil, null);
  assert.equal(parsed.quotas.length, 2);
  assert.equal(parsed.quotas[0].group, "Claude");
  assert.equal(parsed.quotas[0].window, "Weekly");
  assert.equal(parsed.quotas[0].usedPct, 33);
  assert.equal(parsed.quotas[0].remainingPct, 67);
  assert.equal(parsed.quotas[1].group, "Sonnet");
  assert.equal(parsed.quotas[1].remainingPct, 83);

  const exhausted = parseAnthropicUsage({
    five_hour: { utilization: 100, resets_at: "2026-12-09T17:00:00Z", locked_reason: null },
    seven_day: { utilization: 40, resets_at: "2026-12-13T03:00:00Z", locked_reason: null },
    limits: [
      { kind: "session", percent: 100, resets_at: "2026-12-09T17:00:00Z" },
      { kind: "weekly_all", percent: 40, resets_at: "2026-12-13T03:00:00Z" },
    ],
  });
  assert.equal(exhausted.exhaustedUntil, "2026-12-09T17:00:00.000Z");
  assert.match(exhausted.exhaustedReason ?? "", /5h limit reached/);
});

test("classifyFailoverReason distinguishes temporary rate limits from auto-pause auth/billing errors", () => {
  const rl = classifyFailoverReason({ errorCategory: "rate-limit" });
  assert.equal(rl.shouldFailover, true);
  assert.equal(rl.shouldPause, false);

  const r429 = classifyFailoverReason({ httpStatusCode: 429 });
  assert.equal(r429.shouldFailover, true);
  assert.equal(r429.shouldPause, false);

  const blocked = classifyFailoverReason({ rateLimitStatus: "blocked" });
  assert.equal(blocked.shouldFailover, true);
  assert.equal(blocked.shouldPause, false);

  const billing = classifyFailoverReason({ errorCategory: "billing" });
  assert.equal(billing.shouldFailover, true);
  assert.equal(billing.shouldPause, true);

  const unauth = classifyFailoverReason({ errorCategory: "unauthorized" });
  assert.equal(unauth.shouldFailover, true);
  assert.equal(unauth.shouldPause, true);
  assert.equal(unauth.isAuthError, true);

  const oauth403 = classifyFailoverReason({
    errorCategory: "policy",
    httpStatusCode: 403,
    providerCode: "oauth_not_allowed_for_organization",
  });
  assert.equal(oauth403.shouldFailover, true);
  assert.equal(oauth403.shouldPause, true);
  assert.equal(oauth403.isAuthError, true);

  assert.equal(classifyFailoverReason({ errorCategory: "bad-request" }).shouldFailover, false);
  assert.equal(classifyFailoverReason({ errorCategory: "context-window-exceeded" }).shouldFailover, false);
});

test("pruneThreadBindings retains most recently updated bindings up to limit", () => {
  const bindings = {
    t1: { accountId: "account-1", assignedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
    t2: { accountId: "account-2", assignedAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-03T00:00:00Z" },
    t3: { accountId: "account-1", assignedAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z" },
  };
  const pruned = pruneThreadBindings(bindings, 2);
  assert.deepEqual(Object.keys(pruned).sort(), ["t2", "t3"]);
});

test("PoolStore symlinks shared assets, mirrors only mcpServers, and safely removes slot", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "claude-pool-store-"));
  try {
    const sysClaude = path.join(tmpHome, ".claude");
    fs.mkdirSync(path.join(sysClaude, "projects"), { recursive: true });
    fs.mkdirSync(path.join(sysClaude, "skills"), { recursive: true });
    fs.writeFileSync(path.join(sysClaude, "settings.json"), JSON.stringify({ model: "opus" }));
    fs.writeFileSync(path.join(sysClaude, "projects", "thread-1.jsonl"), '{"msg":"hi"}\n');
    fs.writeFileSync(
      path.join(tmpHome, ".claude.json"),
      JSON.stringify({
        mcpServers: { repowise: { url: "http://127.0.0.1:7339" } },
        oauthAccount: { emailAddress: "primary@example.com" },
        userID: "primary-user-id",
      }),
    );

    const store = new PoolStore({ homeDir: tmpHome });
    const slot2 = store.slotDir("account-2");
    store.prepareIsolatedSlot(slot2);

    // Shared conversation transcript is visible inside slot-2
    assert.equal(
      fs.readFileSync(path.join(slot2, "projects", "thread-1.jsonl"), "utf8"),
      '{"msg":"hi"}\n',
    );
    // mcpServers mirrored, oauthAccount and userID NOT copied
    const slotJson = JSON.parse(fs.readFileSync(path.join(slot2, ".claude.json"), "utf8"));
    assert.deepEqual(slotJson.mcpServers, { repowise: { url: "http://127.0.0.1:7339" } });
    assert.equal(slotJson.oauthAccount, undefined);
    assert.equal(slotJson.userID, undefined);

    // Removing isolated slot never deletes `~/.claude/projects/thread-1.jsonl`
    store.removeIsolatedSlot(slot2);
    assert.equal(fs.existsSync(slot2), false);
    assert.equal(fs.existsSync(path.join(sysClaude, "projects", "thread-1.jsonl")), true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("ClaudePoolService pins threads round-robin and fails over cleanly on quota limit", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "claude-pool-svc-"));
  try {
    const store = new PoolStore({ homeDir: tmpHome });
    const slot2 = store.slotDir("account-2");
    const state = createEmptyPoolState();
    state.accounts = [
      makeAccount({
        id: "account-1",
        label: "Primary",
        useSystemHome: true,
        configDir: store.systemClaudeDir,
        email: "one@example.com",
      }),
      makeAccount({
        id: "account-2",
        label: "Secondary",
        useSystemHome: false,
        configDir: slot2,
        email: "two@example.com",
      }),
    ];
    store.save(state);

    let nowMs = Date.parse("2026-12-09T12:00:00Z");
    const creds = new CredentialsService({
      homeDir: tmpHome,
      platform: "linux",
      username: "tester",
    });
    const service = new ClaudePoolService({
      store,
      credentials: creds,
      now: () => nowMs,
    });

    // Thread 1 -> account-1 (system)
    const r1 = await service.resolveThreadAccount("thr_1");
    assert.equal(r1.accountId, "account-1");
    assert.equal(r1.useSystemHome, true);
    assert.equal(r1.newlyAssigned, true);

    // Thread 1 again -> stays pinned to account-1
    const r1Again = await service.resolveThreadAccount("thr_1");
    assert.equal(r1Again.accountId, "account-1");
    assert.equal(r1Again.newlyAssigned, false);

    // Thread 2 -> account-2 (isolated slot)
    const r2 = await service.resolveThreadAccount("thr_2");
    assert.equal(r2.accountId, "account-2");
    assert.equal(r2.useSystemHome, false);
    assert.equal(r2.configDir, slot2);
    assert.equal(r2.newlyAssigned, true);

    // Thread 3 -> wraps back to account-1
    const r3 = await service.resolveThreadAccount("thr_3");
    assert.equal(r3.accountId, "account-1");

    // Failover thr_1 -> marks account-1 on cooldown and moves thr_1 to account-2
    const fo = await service.failoverThread({
      threadId: "thr_1",
      reason: "5h rate limit",
      retryAtMs: nowMs + 600_000,
    });
    assert.equal(fo.switched, true);
    assert.equal(fo.previousAccountId, "account-1");
    assert.equal(fo.nextAccountId, "account-2");

    // Resolving thr_1 now returns account-2
    const r1After = await service.resolveThreadAccount("thr_1");
    assert.equal(r1After.accountId, "account-2");

    // Manual switch back to account-1
    const manual = await service.switchThreadAccount("thr_1", "account-1");
    assert.equal(manual.accountId, "account-1");
    assert.equal(service.getThreadAccount("thr_1").accountId, "account-1");

    // Advance time past cooldown -> account-1 is healthy again
    nowMs += 700_000;
    const status = await service.getStatus();
    assert.equal(status.accounts.length, 2);
    assert.equal(status.totalAssignedThreads, 3);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("failoverThread with pauseAccount permanently pauses failing account and never expires after 30 minutes", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "claude-pool-autopause-"));
  try {
    const store = new PoolStore({ homeDir: tmpHome });
    const state = createEmptyPoolState();
    state.accounts = [
      makeAccount({
        id: "account-1",
        label: "Primary",
        useSystemHome: true,
        configDir: store.systemClaudeDir,
        email: "one@example.com",
      }),
      makeAccount({
        id: "account-2",
        label: "Secondary",
        useSystemHome: false,
        configDir: store.slotDir("account-2"),
        email: "two@example.com",
      }),
    ];
    store.save(state);

    let nowMs = Date.parse("2026-12-17T12:00:00Z");
    const service = new ClaudePoolService({
      store,
      credentials: new CredentialsService({ homeDir: tmpHome, platform: "linux", username: "tester" }),
      now: () => nowMs,
    });

    // Assign thr_1 -> account-1, thr_2 -> account-2, thr_3 -> account-1, thr_4 -> account-2
    assert.equal((await service.resolveThreadAccount("thr_1")).accountId, "account-1");
    assert.equal((await service.resolveThreadAccount("thr_2")).accountId, "account-2");
    assert.equal((await service.resolveThreadAccount("thr_3")).accountId, "account-1");
    assert.equal((await service.resolveThreadAccount("thr_4")).accountId, "account-2");

    // thr_2 hits a subscription/billing error -> auto-pause account-2
    const fo = await service.failoverThread({
      threadId: "thr_2",
      reason: "Claude subscription/auth error (oauth_not_allowed_for_organization)",
      pauseAccount: true,
      policyUpdatedAt: nowMs,
    });
    assert.equal(fo.switched, true);
    assert.equal(fo.pausedAccount, true);
    assert.equal(fo.previousAccountId, "account-2");
    assert.equal(fo.previousAccountEmail, "two@example.com");
    assert.deepEqual(fo.boundThreadIds, ["thr_4"]);
    assert.equal(fo.nextAccountId, "account-1");

    // Even 3 hours later, account-2 stays paused and all new + previously pinned threads route to account-1
    nowMs += 3 * 60 * 60 * 1000;
    const status = await service.getStatus();
    const acc2 = status.accounts.find((a) => a.id === "account-2");
    assert.equal(acc2?.enabled, false);
    assert.equal(acc2?.quotaExhaustedUntil, null);
    assert.match(acc2?.quotaError ?? "", /oauth_not_allowed_for_organization/);

    assert.equal((await service.resolveThreadAccount("thr_new")).accountId, "account-1");
    assert.equal((await service.resolveThreadAccount("thr_4")).accountId, "account-1");

    // Re-enabling manually clears the error and brings account-2 back into rotation
    const resumed = service.updateAccount({ id: "account-2", enabled: true });
    const acc2Resumed = resumed.accounts.find((a) => a.id === "account-2");
    assert.equal(acc2Resumed?.enabled, true);
    assert.equal(acc2Resumed?.quotaError, null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("applyEmailPolicies and resolveThreadAccount sync pause state across hosts without overwriting newer toggles", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "claude-pool-sync-"));
  try {
    const store = new PoolStore({ homeDir: tmpHome });
    const state = createEmptyPoolState();
    state.accounts = [
      makeAccount({
        id: "account-1",
        label: "Primary",
        useSystemHome: true,
        configDir: store.systemClaudeDir,
        email: "Primary@Example.com",
      }),
      makeAccount({
        id: "account-2",
        label: "Secondary",
        useSystemHome: false,
        configDir: store.slotDir("account-2"),
        email: "Two@Example.com",
      }),
    ];
    store.save(state);

    const service = new ClaudePoolService({
      store,
      credentials: new CredentialsService({ homeDir: tmpHome, platform: "linux", username: "tester" }),
      now: () => 2000,
    });

    // Pin thr_1 -> account-1, thr_2 -> account-2
    assert.equal((await service.resolveThreadAccount("thr_1")).accountId, "account-1");
    assert.equal((await service.resolveThreadAccount("thr_2")).accountId, "account-2");
    assert.deepEqual(service.listAccountThreads("account-2"), {
      threadIds: ["thr_2"],
      email: "Two@Example.com",
    });

    // Sync pause policy from another host (case-insensitive email match)
    const synced = await service.applyEmailPolicies([
      {
        email: "two@example.com",
        enabled: false,
        reason: "Claude billing/subscription error (billing)",
        updatedAt: 1500,
      },
    ]);
    assert.deepEqual(synced.pausedThreadIds, ["thr_2"]);
    assert.equal(synced.status.accounts.find((a) => a.id === "account-2")?.enabled, false);

    // Offline host catching up via resolveThreadAccount with an older policy must NOT overwrite newer toggle
    service.updateAccount({ id: "account-2", enabled: true, makeNext: true, policyUpdatedAt: 2500 });
    const resolved = await service.resolveThreadAccount("thr_3", [
      {
        email: "two@example.com",
        enabled: false,
        reason: "stale pause",
        updatedAt: 1500,
      },
    ]);
    assert.equal(resolved.accountId, "account-2");
    assert.equal((await service.getStatus()).accounts.find((a) => a.id === "account-2")?.enabled, true);

    // Newer policy sent via resolveThreadAccount pauses immediately even when account-2 is next
    service.updateAccount({ id: "account-2", makeNext: true });
    const resolvedAfterNewPause = await service.resolveThreadAccount("thr_4", [
      {
        email: "two@example.com",
        enabled: false,
        reason: null,
        updatedAt: 3000,
      },
    ]);
    assert.equal(resolvedAfterNewPause.accountId, "account-1");
    assert.equal((await service.getStatus()).accounts.find((a) => a.id === "account-2")?.enabled, false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
