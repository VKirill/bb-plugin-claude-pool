import { useSyncExternalStore } from "react";

const en = {
  sectionTitle: "Claude Code Pool — accounts",
  sectionDescription:
    "Pool of Claude Code accounts on top of the built-in Claude Code provider: round-robin chat rotation, live Anthropic quotas and automatic failover.",
  intro:
    "spreads new BB Claude Code chats across multiple Claude accounts in turn (round-robin) without replacing the built-in Claude Code provider. Each extra account stores its sign-in in its own CLAUDE_CONFIG_DIR slot while sharing history (~/.claude/projects), settings, skills, hooks and MCP servers. When an account hits its limit, the thread moves to a healthy account and retries automatically.",
  loading: "Checking Claude Code accounts on connected machines…",
  refreshStatus: "Refresh status",
  noHostsWithClaude:
    "No connected machine has the Claude Code CLI (`claude`). Install Claude Code on a machine connected to BB, sign in with `claude auth login`, then press “Refresh status”.",
  mainAccountCli: "Main account (CLI)",
  neverUsed: "not used yet",
  signedIn: "Signed in",
  signedOut: "Signed out",
  systemCli: "System CLI",
  isolatedSlot: "Isolated slot",
  paused: "Paused",
  limitUntil: "Limited until {time}",
  nextChat: "Next chat",
  chats: "Chats",
  excludedTemporarily: "Temporarily out of rotation: {reason}",
  clearLimit: "Clear limit",
  makeNext: "Make next",
  pause: "Pause",
  enable: "Add to rotation",
  checkQuotas: "Check quotas",
  relogin: "Sign in again",
  remove: "Remove",
  confirmRemove: "Click again to remove",
  hostError: "Host connection error: {error}",
  hostNoResponse: "No response from the host",
  hostOffline: "Machine is offline",
  claudeInstalled: "claude installed",
  claudeMissing: "claude not found",
  activeInRotation: "Active accounts in rotation",
  of: "of",
  assignedChats: "Chats assigned",
  refreshQuotas: "Refresh quotas",
  importSystem: "Import system claude",
  emptyPool:
    "The pool has no accounts yet. Press “Import system claude” to register the account already signed in to Claude Code, or “+ Add account via link” to sign in to another Claude account.",
  claudeSignInFor: "Claude sign-in for “{label}” ({id})",
  signInSteps:
    "1. Open the link below (preferably in a private/incognito window so you can sign in to another Claude account). 2. Copy the authorization code shown after login and paste it here:",
  openClaudeSignIn: "Open Claude sign-in page",
  copyLink: "Copy link",
  linkCopied: "Link copied",
  codePlaceholder: "Paste the authorization code here…",
  confirmCode: "Confirm code",
  cancel: "Cancel",
  newAccountPlaceholder: "Name for the new account (e.g. Claude Max #2)",
  addViaLink: "+ Add account via link",
  quotaLeft: "{pct}% left",
  threadBadgeTitle: "Claude Code Pool account",
  switchThreadTo: "Switch this chat to:",
  unassignedThread: "Next in rotation",
  switching: "Switching…",
};

export type I18nKey = keyof typeof en;

const ru: Record<I18nKey, string> = {
  sectionTitle: "Claude Code Pool — аккаунты",
  sectionDescription:
    "Пул аккаунтов для встроенного провайдера Claude Code: новые чаты распределяются по очереди, квоты видны сразу, а при лимите чат переходит на другой аккаунт.",
  intro:
    "распределяет новые чаты встроенного провайдера Claude Code по очереди между несколькими аккаунтами Claude. Каждый дополнительный аккаунт хранит вход в отдельной папке CLAUDE_CONFIG_DIR, а история переписки (~/.claude/projects), настройки, скиллы, хуки и MCP-серверы остаются общими. При упоре в лимит чат автоматически переключается на свободный аккаунт и повторяет ход.",
  loading: "Проверяю аккаунты Claude Code на подключённых машинах…",
  refreshStatus: "Обновить статус",
  noHostsWithClaude:
    "Ни на одной подключённой машине не найден Claude Code CLI (`claude`). Установите Claude Code на машину, подключённую к BB, войдите через `claude auth login` и нажмите «Обновить статус».",
  mainAccountCli: "Основной аккаунт (CLI)",
  neverUsed: "ещё не использовался",
  signedIn: "Авторизован",
  signedOut: "Не авторизован",
  systemCli: "Системный CLI",
  isolatedSlot: "Изолированный слот",
  paused: "На паузе",
  limitUntil: "Лимит до {time}",
  nextChat: "Следующий чат",
  chats: "Чатов",
  excludedTemporarily: "Временно исключён из очереди: {reason}",
  clearLimit: "Сбросить лимит",
  makeNext: "Сделать следующим",
  pause: "Поставить на паузу",
  enable: "Включить в ротацию",
  checkQuotas: "Проверить квоты",
  relogin: "Перевойти по ссылке",
  remove: "Удалить",
  confirmRemove: "Нажмите ещё раз для удаления",
  hostError: "Ошибка связи с хостом: {error}",
  hostNoResponse: "Нет ответа от хоста",
  hostOffline: "Машина не в сети",
  claudeInstalled: "claude установлен",
  claudeMissing: "claude не найден",
  activeInRotation: "Активных аккаунтов в ротации",
  of: "из",
  assignedChats: "Привязано чатов",
  refreshQuotas: "Обновить квоты",
  importSystem: "Импортировать системный claude",
  emptyPool:
    "В пуле пока нет аккаунтов. Нажмите «Импортировать системный claude», чтобы добавить текущий вход Claude Code, или «+ Добавить аккаунт по ссылке», чтобы войти в другой аккаунт Claude.",
  claudeSignInFor: "Вход в Claude для «{label}» ({id})",
  signInSteps:
    "1. Откройте ссылку ниже (лучше в окне инкогнито, чтобы войти в нужный аккаунт Claude). 2. Скопируйте код авторизации после входа и вставьте сюда:",
  openClaudeSignIn: "Открыть страницу входа Claude",
  copyLink: "Скопировать ссылку",
  linkCopied: "Ссылка скопирована",
  codePlaceholder: "Вставьте код авторизации сюда…",
  confirmCode: "Подтвердить код",
  cancel: "Отмена",
  newAccountPlaceholder: "Название нового аккаунта (например, Claude Max #2)",
  addViaLink: "+ Добавить аккаунт по ссылке",
  quotaLeft: "осталось {pct}%",
  threadBadgeTitle: "Аккаунт Claude Code Pool",
  switchThreadTo: "Переключить этот чат на:",
  unassignedThread: "Следующий по очереди",
  switching: "Переключаю…",
};

export type Locale = "en" | "ru";

function russifierActive(): boolean {
  try {
    if (globalThis.localStorage?.getItem("bb-plugin-ru:enabled") === "off") return false;
  } catch {
    // ignore
  }
  const labels =
    globalThis.document?.querySelectorAll(
      '[data-sidebar="sidebar"] button[aria-label], header button[aria-label]',
    ) ?? [];
  return Array.from(labels)
    .slice(0, 12)
    .some((button) => /[А-Яа-яЁё]/.test(button.getAttribute("aria-label") ?? ""));
}

export function detectLocale(): Locale {
  const lang = globalThis.document?.documentElement?.lang ?? "";
  if (lang.toLowerCase().startsWith("ru")) return "ru";
  return russifierActive() ? "ru" : "en";
}

export function t(
  key: I18nKey,
  vars?: Record<string, string | number>,
  locale: Locale = detectLocale(),
): string {
  let text = (locale === "ru" ? ru : en)[key];
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
  }
  return text;
}

function subscribe(listener: () => void): () => void {
  const id = window.setInterval(listener, 1500);
  return () => window.clearInterval(id);
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, detectLocale, () => "en");
}
