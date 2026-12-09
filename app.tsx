import { useCallback, useEffect, useState } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { ClaudeAccountView, HostEntry, ThreadAccountInfo } from "./contract";
import { detectLocale, t, useLocale } from "./i18n";
import type { rpcContract } from "./server";

const DEFAULT_SYSTEM_LABELS = new Set(["Main account (CLI)", "Основной аккаунт (CLI)"]);

function displayLabel(label: string): string {
  return DEFAULT_SYSTEM_LABELS.has(label) ? t("mainAccountCli") : label;
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return t("neverUsed");
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return t("neverUsed");
  return new Date(ms).toLocaleString();
}

function AccountRowCard({
  account,
  busy,
  onMakeNext,
  onToggleEnabled,
  onClearQuota,
  onCheck,
  onReloginLink,
  onRemove,
}: {
  account: ClaudeAccountView;
  busy: boolean;
  onMakeNext: (id: string) => void;
  onToggleEnabled: (id: string, enabled: boolean) => void;
  onClearQuota: (id: string) => void;
  onCheck: (id: string) => void;
  onReloginLink: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  useLocale();
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  useEffect(() => {
    if (!confirmingRemove) return;
    const timer = setTimeout(() => setConfirmingRemove(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmingRemove]);

  const isSignedIn = account.status === "signed_in";
  const hasQuotaCooldown = Boolean(
    account.quotaExhaustedUntil && Date.parse(account.quotaExhaustedUntil) > Date.now(),
  );

  return (
    <div className="rounded-md border p-3 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-sm">{displayLabel(account.label)}</span>
          <span className="text-xs text-muted-foreground">({account.id})</span>
          {account.email ? (
            <span className="text-xs text-muted-foreground">{account.email}</span>
          ) : null}
          {account.plan ? (
            <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              {account.plan}
            </span>
          ) : null}
          <span
            className={`rounded px-2 py-0.5 text-xs font-medium ${
              isSignedIn
                ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                : "bg-amber-500/15 text-amber-600 dark:text-amber-400"
            }`}
          >
            {isSignedIn ? t("signedIn") : t("signedOut")}
          </span>
          <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {account.useSystemHome ? t("systemCli") : t("isolatedSlot")}
          </span>
          {!account.enabled ? (
            <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              {t("paused")}
            </span>
          ) : null}
          {hasQuotaCooldown ? (
            <span className="rounded bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive">
              {t("limitUntil", { time: formatTimestamp(account.quotaExhaustedUntil) })}
            </span>
          ) : null}
          {account.isNextInRotation ? (
            <span className="rounded bg-blue-500/15 px-2 py-0.5 text-xs font-medium text-blue-600 dark:text-blue-400">
              {t("nextChat")}
            </span>
          ) : null}
        </div>
        <div className="text-xs text-muted-foreground">
          {t("chats")}: <span className="font-medium text-foreground">{account.assignedThreads}</span> ·{" "}
          {formatTimestamp(account.lastUsedAt)}
        </div>
      </div>

      {account.quotas.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-0.5">
          {account.quotas.map((q) => (
            <div
              key={`${q.group}-${q.window}`}
              className="rounded border bg-muted/30 px-2 py-1 text-xs flex items-center justify-between gap-2"
            >
              <span className="text-muted-foreground truncate">
                {q.group} · {q.window}
              </span>
              <span
                className={`font-medium ${
                  q.locked || q.remainingPct <= 10
                    ? "text-destructive"
                    : q.remainingPct <= 35
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-emerald-600 dark:text-emerald-400"
                }`}
              >
                {t("quotaLeft", { pct: q.remainingPct })}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {hasQuotaCooldown && account.quotaError ? (
        <div className="text-xs text-destructive">
          {t("excludedTemporarily", { reason: account.quotaError })}
        </div>
      ) : null}

      <div className="flex flex-wrap gap-1.5 pt-1">
        {hasQuotaCooldown ? (
          <button
            type="button"
            className="rounded border px-2 py-1 text-xs hover:bg-muted"
            disabled={busy}
            onClick={() => onClearQuota(account.id)}
          >
            {t("clearLimit")}
          </button>
        ) : null}
        {!account.isNextInRotation && account.enabled && isSignedIn ? (
          <button
            type="button"
            className="rounded border px-2 py-1 text-xs hover:bg-muted"
            disabled={busy}
            onClick={() => onMakeNext(account.id)}
          >
            {t("makeNext")}
          </button>
        ) : null}
        <button
          type="button"
          className="rounded border px-2 py-1 text-xs hover:bg-muted"
          disabled={busy}
          onClick={() => onToggleEnabled(account.id, !account.enabled)}
        >
          {account.enabled ? t("pause") : t("enable")}
        </button>
        <button
          type="button"
          className="rounded border px-2 py-1 text-xs hover:bg-muted"
          disabled={busy}
          onClick={() => onCheck(account.id)}
        >
          {t("checkQuotas")}
        </button>
        {!account.useSystemHome ? (
          <button
            type="button"
            className="rounded border px-2 py-1 text-xs hover:bg-muted"
            disabled={busy}
            onClick={() => onReloginLink(account.id)}
          >
            {t("relogin")}
          </button>
        ) : null}
        <button
          type="button"
          className="rounded border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
          disabled={busy}
          onClick={() => {
            if (!confirmingRemove) {
              setConfirmingRemove(true);
              return;
            }
            setConfirmingRemove(false);
            onRemove(account.id);
          }}
        >
          {confirmingRemove ? t("confirmRemove") : t("remove")}
        </button>
      </div>
    </div>
  );
}

function HostPoolCard({
  host,
  busy,
  onCheckAll,
  onCheckOne,
  onStartLogin,
  onCompleteLogin,
  onCancelLogin,
  onImportCli,
  onUpdateAccount,
  onRemoveAccount,
}: {
  host: HostEntry;
  busy: boolean;
  onCheckAll: (hostId: string) => void;
  onCheckOne: (hostId: string, id: string) => void;
  onStartLogin: (hostId: string, opts: { id?: string; label?: string }) => void;
  onCompleteLogin: (hostId: string, sessionId: string, code: string) => void;
  onCancelLogin: (hostId: string, sessionId: string) => void;
  onImportCli: (hostId: string, label?: string) => void;
  onUpdateAccount: (
    hostId: string,
    opts: { id: string; enabled?: boolean; makeNext?: boolean; clearQuota?: boolean },
  ) => void;
  onRemoveAccount: (hostId: string, id: string) => void;
}) {
  useLocale();
  const [newLabel, setNewLabel] = useState("");
  const [authCode, setAuthCode] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);

  const st = host.status;
  if (!st) {
    return (
      <div className="rounded-md border p-3 text-sm">
        <div className="font-medium">{host.name}</div>
        <div className="text-muted-foreground">
          {host.error
            ? t("hostError", { error: host.error })
            : host.connected
              ? t("hostNoResponse")
              : t("hostOffline")}
        </div>
      </div>
    );
  }

  const pending = st.pendingLogin;
  const activeCount = st.accounts.filter((a) => a.enabled && a.status === "signed_in").length;

  const copyAuthUrl = () => {
    if (!pending?.authUrl) return;
    void globalThis.navigator?.clipboard?.writeText(pending.authUrl);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 2000);
  };

  return (
    <div className="rounded-md border p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">
            {host.name}{" "}
            <span className="text-xs font-normal text-muted-foreground">
              ({st.claudeFound ? t("claudeInstalled") : t("claudeMissing")})
            </span>
          </div>
          <div className="text-xs text-muted-foreground">
            {t("activeInRotation")}: <span className="font-medium text-foreground">{activeCount}</span>{" "}
            {t("of")} {st.accounts.length} · {t("assignedChats")}: {st.totalAssignedThreads}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
            disabled={busy || !st.claudeFound}
            onClick={() => onCheckAll(host.hostId)}
          >
            {t("refreshQuotas")}
          </button>
          <button
            type="button"
            className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
            disabled={busy || !st.claudeFound}
            onClick={() => onImportCli(host.hostId, newLabel.trim() || undefined)}
          >
            {t("importSystem")}
          </button>
        </div>
      </div>

      {st.problems.map((p) => (
        <div key={p} className="rounded bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {p}
        </div>
      ))}

      <div className="flex flex-col gap-2">
        {st.accounts.length === 0 ? (
          <div className="text-xs text-muted-foreground">{t("emptyPool")}</div>
        ) : (
          st.accounts.map((acc) => (
            <AccountRowCard
              key={acc.id}
              account={acc}
              busy={busy}
              onMakeNext={(id) => onUpdateAccount(host.hostId, { id, makeNext: true })}
              onToggleEnabled={(id, enabled) => onUpdateAccount(host.hostId, { id, enabled })}
              onClearQuota={(id) => onUpdateAccount(host.hostId, { id, clearQuota: true })}
              onCheck={(id) => onCheckOne(host.hostId, id)}
              onReloginLink={(id) => onStartLogin(host.hostId, { id })}
              onRemove={(id) => onRemoveAccount(host.hostId, id)}
            />
          ))
        )}
      </div>

      {pending ? (
        <div className="rounded-md border border-blue-500/40 bg-blue-500/5 p-3 flex flex-col gap-2">
          <div className="text-xs font-medium">
            {t("claudeSignInFor", { label: pending.label, id: pending.accountId })}
          </div>
          <div className="text-xs text-muted-foreground">{t("signInSteps")}</div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={pending.authUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded border px-2.5 py-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:bg-muted"
            >
              {t("openClaudeSignIn")}
            </a>
            <button
              type="button"
              className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
              onClick={copyAuthUrl}
            >
              {copiedUrl ? t("linkCopied") : t("copyLink")}
            </button>
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            <input
              type="text"
              value={authCode}
              onChange={(e) => setAuthCode(e.target.value)}
              placeholder={t("codePlaceholder")}
              className="flex-1 min-w-[220px] rounded border bg-background px-2.5 py-1 text-xs"
            />
            <button
              type="button"
              className="rounded bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
              disabled={busy || !authCode.trim()}
              onClick={() => {
                onCompleteLogin(host.hostId, pending.sessionId, authCode.trim());
                setAuthCode("");
              }}
            >
              {t("confirmCode")}
            </button>
            <button
              type="button"
              className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
              disabled={busy}
              onClick={() => onCancelLogin(host.hostId, pending.sessionId)}
            >
              {t("cancel")}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 pt-1 border-t">
          <input
            type="text"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder={t("newAccountPlaceholder")}
            className="flex-1 min-w-[220px] rounded border bg-background px-2.5 py-1 text-xs"
          />
          <button
            type="button"
            className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-muted"
            disabled={busy || !st.claudeFound}
            onClick={() => {
              onStartLogin(host.hostId, { label: newLabel.trim() || undefined });
              setNewLabel("");
            }}
          >
            {t("addViaLink")}
          </button>
        </div>
      )}
    </div>
  );
}

function ClaudePoolSettings() {
  useLocale();
  const rpc = useRpc<typeof rpcContract>();
  const [hosts, setHosts] = useState<HostEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const runRpc = useCallback(async <T extends { hosts: HostEntry[] }>(fn: () => Promise<T>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fn();
      setHosts(res.hosts);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const load = useCallback(() => {
    void runRpc(() => rpc.call("hosts", {}));
  }, [rpc, runRpc]);

  useEffect(() => load(), [load]);

  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-md border p-3 text-xs text-muted-foreground">
        <strong>Claude Code Pool</strong> {t("intro")}
      </div>
      {error ? <div className="rounded bg-destructive/10 p-2 text-xs text-destructive">{error}</div> : null}
      {hosts === null ? <div className="text-sm text-muted-foreground">{t("loading")}</div> : null}
      {hosts !== null && !hosts.some((h) => h.connected && (h.status?.claudeFound || h.error)) ? (
        <div className="rounded-md border p-3 text-xs text-muted-foreground">
          {t("noHostsWithClaude")}
        </div>
      ) : null}
      {hosts
        ?.filter((h) => h.connected && (h.status?.claudeFound || h.error))
        .map((h) => (
          <HostPoolCard
            key={h.hostId}
            host={h}
            busy={busy}
            onCheckAll={(hostId) => void runRpc(() => rpc.call("checkAccounts", { hostId }))}
            onCheckOne={(hostId, id) => void runRpc(() => rpc.call("checkAccounts", { hostId, id }))}
            onImportCli={(hostId, label) =>
              void runRpc(() => rpc.call("importCliAccount", { hostId, ...(label ? { label } : {}) }))
            }
            onStartLogin={(hostId, opts) =>
              void runRpc(() => rpc.call("startLogin", { hostId, ...opts }))
            }
            onCompleteLogin={(hostId, sessionId, code) =>
              void runRpc(() => rpc.call("completeLogin", { hostId, sessionId, code }))
            }
            onCancelLogin={(hostId, sessionId) =>
              void runRpc(() => rpc.call("cancelLogin", { hostId, sessionId }))
            }
            onUpdateAccount={(hostId, opts) =>
              void runRpc(() => rpc.call("updateAccount", { hostId, ...opts }))
            }
            onRemoveAccount={(hostId, id) =>
              void runRpc(() => rpc.call("removeAccount", { hostId, id }))
            }
          />
        ))}
      <div>
        <button
          type="button"
          className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
          disabled={busy}
          onClick={load}
        >
          {t("refreshStatus")}
        </button>
      </div>
    </div>
  );
}

const threadInfoStore = new Map<string, ThreadAccountInfo | null>();
const threadInfoListeners = new Set<() => void>();

function notifyThreadInfoListeners(): void {
  for (const listener of threadInfoListeners) listener();
}

function useThreadPoolAccount(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [switching, setSwitching] = useState(false);
  const [, setVersion] = useState(0);

  useEffect(() => {
    const listener = () => setVersion((v) => v + 1);
    threadInfoListeners.add(listener);
    return () => {
      threadInfoListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (threadInfoStore.has(threadId)) return;
    let active = true;
    threadInfoStore.set(threadId, null);
    void rpc
      .call("threadAccount", { threadId })
      .then((res) => {
        if (!active) return;
        threadInfoStore.set(threadId, res);
        notifyThreadInfoListeners();
      })
      .catch(() => {
        if (!active) return;
        threadInfoStore.set(threadId, null);
        notifyThreadInfoListeners();
      });
    return () => {
      active = false;
    };
  }, [rpc, threadId]);

  const info = threadInfoStore.get(threadId) ?? null;

  const switchTo = useCallback(
    async (accountId: string) => {
      setSwitching(true);
      try {
        const updated = await rpc.call("switchThreadAccount", { threadId, accountId });
        threadInfoStore.set(threadId, updated);
        notifyThreadInfoListeners();
      } catch {
        // ignore
      } finally {
        setSwitching(false);
      }
    },
    [rpc, threadId],
  );

  return { info, switching, switchTo };
}

function useThreadSegmentVisible({ threadId }: { threadId: string }): boolean {
  const { info } = useThreadPoolAccount(threadId);
  return Boolean(info && info.accounts.length >= 2);
}

function ThreadAccountSummary({
  threadId,
  onToggle,
}: {
  threadId: string;
  onToggle: () => void;
}) {
  useLocale();
  const { info } = useThreadPoolAccount(threadId);
  if (!info || info.accounts.length < 2) return null;

  const badgeText = info.accountLabel
    ? displayLabel(info.accountLabel)
    : info.accountId ?? t("unassignedThread");

  return (
    <button
      type="button"
      title={info.accountEmail ? `${t("threadBadgeTitle")}: ${info.accountEmail}` : t("threadBadgeTitle")}
      onClick={onToggle}
      className="inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      <span className="h-2 w-2 rounded-full bg-emerald-500 shrink-0" />
      <span className="max-w-[160px] truncate">{badgeText}</span>
    </button>
  );
}

function ThreadAccountDetails({
  threadId,
  isExpanded,
  onToggle,
}: {
  threadId: string;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  useLocale();
  const { info, switching, switchTo } = useThreadPoolAccount(threadId);
  if (!isExpanded || !info || info.accounts.length < 2) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 py-1.5 px-2 text-xs">
      <span className="text-muted-foreground mr-1">{t("switchThreadTo")}</span>
      {info.accounts.map((acc) => {
        const active = acc.id === info.accountId;
        return (
          <button
            key={acc.id}
            type="button"
            disabled={switching || active || !acc.enabled || acc.status === "signed_out"}
            onClick={() => {
              void switchTo(acc.id).then(() => onToggle());
            }}
            className={`rounded border px-2 py-0.5 text-xs hover:bg-muted disabled:opacity-50 ${
              active ? "bg-muted font-medium text-foreground" : "text-muted-foreground"
            }`}
          >
            {displayLabel(acc.label)}
            {acc.email ? ` (${acc.email})` : ""}
            {active ? " ✓" : ""}
          </button>
        );
      })}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "claude-pool-accounts",
    title: t("sectionTitle", undefined, detectLocale()),
    description: t("sectionDescription", undefined, detectLocale()),
    component: ClaudePoolSettings,
  });
  app.slots.experimental_threadContextSegment({
    id: "claude-pool-thread-account",
    title: t("threadBadgeTitle", undefined, detectLocale()),
    group: "claude-pool",
    useVisible: useThreadSegmentVisible,
    summary: ThreadAccountSummary,
    details: ThreadAccountDetails,
  });
});
