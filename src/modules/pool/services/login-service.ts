import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import type { PendingLoginView } from "../../../../contract.js";
import {
  extractClaudeAuthUrl,
  normalizeAuthCodeInput,
  stripTerminalEscapes,
} from "../models/pool-types.ts";
import { cleanClaudeEnv } from "./credentials-service.ts";

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const URL_WAIT_TIMEOUT_MS = 12_000;
const COMPLETE_WAIT_TIMEOUT_MS = 20_000;

interface ActiveLoginSession {
  sessionId: string;
  accountId: string;
  label: string;
  configDir: string;
  authUrl: string;
  wantsCode: boolean;
  startedAt: string;
  child: ChildProcess;
  output: string;
  exited: boolean;
  exitCode: number | null;
  exitPromise: Promise<{ code: number | null; output: string }>;
  timeoutTimer: ReturnType<typeof setTimeout>;
  releaseWorker?: () => void;
}

export class LoginService {
  private active: ActiveLoginSession | null = null;

  getPending(): PendingLoginView | null {
    if (!this.active || this.active.exited) return null;
    return {
      sessionId: this.active.sessionId,
      accountId: this.active.accountId,
      label: this.active.label,
      authUrl: this.active.authUrl,
      wantsCode: this.active.wantsCode,
      startedAt: this.active.startedAt,
    };
  }

  /**
   * Starts `claude auth login --claudeai` for an isolated `CLAUDE_CONFIG_DIR`,
   * suppressing auto-opening a local browser so the link can be opened on any device.
   */
  async start(opts: {
    claudePath: string;
    accountId: string;
    label: string;
    configDir: string;
    platform?: NodeJS.Platform;
    retainWorker?: () => () => void;
    onFinished?: (accountId: string, success: boolean) => void;
  }): Promise<PendingLoginView> {
    this.cancel();

    const platform = opts.platform ?? process.platform;
    const env = cleanClaudeEnv(process.env, opts.configDir);
    // Prevent headless/remote hosts from popping open a browser window; `claude auth login`
    // immediately prints the authorization URL and prompts for the callback code on stdin.
    env["BROWSER"] = platform === "win32" ? "cmd" : "/usr/bin/true";
    env["NO_COLOR"] = "1";

    const child = spawn(opts.claudePath, ["auth", "login", "--claudeai"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const sessionId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const releaseWorker = opts.retainWorker ? opts.retainWorker() : undefined;

    let resolveExit!: (res: { code: number | null; output: string }) => void;
    const exitPromise = new Promise<{ code: number | null; output: string }>((resolve) => {
      resolveExit = resolve;
    });

    const session: ActiveLoginSession = {
      sessionId,
      accountId: opts.accountId,
      label: opts.label,
      configDir: opts.configDir,
      authUrl: "",
      wantsCode: false,
      startedAt,
      child,
      output: "",
      exited: false,
      exitCode: null,
      exitPromise,
      releaseWorker,
      timeoutTimer: setTimeout(() => {
        if (this.active?.sessionId === sessionId) {
          this.cancel(sessionId);
        }
      }, LOGIN_TIMEOUT_MS),
    };

    this.active = session;

    let urlReadyResolve!: (url: string) => void;
    let urlReadyReject!: (err: Error) => void;
    const urlReady = new Promise<string>((resolve, reject) => {
      urlReadyResolve = resolve;
      urlReadyReject = reject;
    });
    let urlSettled = false;

    const handleChunk = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      session.output = (session.output + text).slice(-16_384);
      const clean = stripTerminalEscapes(session.output);
      if (/paste code here/i.test(clean)) {
        session.wantsCode = true;
      }
      if (!session.authUrl) {
        const found = extractClaudeAuthUrl(session.output);
        if (found) {
          session.authUrl = found;
          if (!urlSettled) {
            urlSettled = true;
            urlReadyResolve(found);
          }
        }
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);

    child.on("error", (err) => {
      this.finishSession(session, null, resolveExit, opts.onFinished);
      if (!urlSettled) {
        urlSettled = true;
        urlReadyReject(new Error(`Failed to launch claude auth login: ${err.message}`));
      }
    });

    child.on("close", (code) => {
      this.finishSession(session, code, resolveExit, opts.onFinished);
      if (!urlSettled) {
        urlSettled = true;
        const cleanTail = stripTerminalEscapes(session.output).trim().slice(-240);
        urlReadyReject(
          new Error(
            code === 0
              ? "Claude login finished immediately without printing a URL."
              : `claude auth login exited (${code ?? "signal"})${cleanTail ? `: ${cleanTail}` : ""}`,
          ),
        );
      }
    });

    const waitTimer = setTimeout(() => {
      if (!urlSettled) {
        urlSettled = true;
        this.cancel(sessionId);
        urlReadyReject(new Error("Timed out waiting for Claude sign-in URL."));
      }
    }, URL_WAIT_TIMEOUT_MS);

    try {
      await urlReady;
    } finally {
      clearTimeout(waitTimer);
    }

    return {
      sessionId: session.sessionId,
      accountId: session.accountId,
      label: session.label,
      authUrl: session.authUrl,
      wantsCode: session.wantsCode,
      startedAt: session.startedAt,
    };
  }

  /**
   * Submits the authorization code pasted by the user into `claude auth login`'s stdin
   * and waits for the CLI to finish storing credentials.
   */
  async complete(opts: {
    sessionId?: string;
    code: string;
  }): Promise<{ accountId: string; ok: boolean; message: string }> {
    const session = this.active;
    if (!session || session.exited) {
      throw new Error("No active Claude sign-in session. Start a new login link first.");
    }
    if (opts.sessionId && opts.sessionId !== session.sessionId) {
      throw new Error("Sign-in session expired or replaced. Start a new login link.");
    }

    const normalized = normalizeAuthCodeInput(opts.code);
    if (!normalized) {
      throw new Error("Authorization code cannot be empty.");
    }

    try {
      session.child.stdin?.write(`${normalized}\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not send code to claude login process: ${msg}`);
    }

    const outcome = await Promise.race([
      session.exitPromise,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), COMPLETE_WAIT_TIMEOUT_MS)),
    ]);

    if (outcome === "timeout") {
      const tail = stripTerminalEscapes(session.output).trim().slice(-200);
      throw new Error(
        `Claude login did not complete within 20s.${tail ? ` Output: ${tail}` : ""}`,
      );
    }

    const cleanTail = stripTerminalEscapes(outcome.output).trim().slice(-240);
    return {
      accountId: session.accountId,
      ok: outcome.code === 0,
      message: outcome.code === 0 ? "Signed in" : cleanTail || `claude auth login exited with code ${outcome.code}`,
    };
  }

  cancel(sessionId?: string): void {
    const session = this.active;
    if (!session) return;
    if (sessionId && session.sessionId !== sessionId) return;
    clearTimeout(session.timeoutTimer);
    this.active = null;
    if (!session.exited) {
      session.exited = true;
      try {
        session.child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    try {
      session.releaseWorker?.();
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.cancel();
  }

  private finishSession(
    session: ActiveLoginSession,
    code: number | null,
    resolveExit: (res: { code: number | null; output: string }) => void,
    onFinished?: (accountId: string, success: boolean) => void,
  ): void {
    if (session.exited) return;
    session.exited = true;
    session.exitCode = code;
    clearTimeout(session.timeoutTimer);
    if (this.active?.sessionId === session.sessionId) {
      this.active = null;
    }
    try {
      session.releaseWorker?.();
    } catch {
      // ignore
    }
    resolveExit({ code, output: session.output });
    try {
      onFinished?.(session.accountId, code === 0);
    } catch {
      // ignore
    }
  }
}
