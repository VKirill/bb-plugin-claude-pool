import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ANTHROPIC_OAUTH_BETA,
  ANTHROPIC_USAGE_URL,
  claudeKeychainService,
  parseAnthropicUsage,
  type ParsedAnthropicUsage,
} from "../models/pool-types.ts";

const execFileAsync = promisify(execFile);

const REQUEST_TIMEOUT_MS = 15_000;
const CLI_TIMEOUT_MS = 12_000;

export interface ClaudeAuthStatusInfo {
  loggedIn: boolean;
  email: string | null;
  plan: string | null;
  authMethod: string | null;
}

export interface CredentialsServiceOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  username?: string;
  fetchImpl?: typeof fetch;
  execFileImpl?: (
    file: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv; timeout?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

const STRIP_CREDENTIAL_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
];

export function cleanClaudeEnv(
  baseEnv: NodeJS.ProcessEnv,
  configDir: string | null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of STRIP_CREDENTIAL_ENV_KEYS) {
    delete env[key];
  }
  if (configDir) {
    env["CLAUDE_CONFIG_DIR"] = configDir;
  } else {
    delete env["CLAUDE_CONFIG_DIR"];
  }
  return env;
}

export class CredentialsService {
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly username: string;
  private readonly fetchImpl: typeof fetch;
  private readonly execImpl: (
    file: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv; timeout?: number },
  ) => Promise<{ stdout: string; stderr: string }>;

  constructor(opts: CredentialsServiceOptions = {}) {
    this.homeDir = opts.homeDir ?? os.homedir();
    this.platform = opts.platform ?? process.platform;
    this.username = opts.username ?? os.userInfo().username;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.execImpl =
      opts.execFileImpl ??
      (async (file, args, options) => {
        const res = await execFileAsync(file, args, {
          ...options,
          encoding: "utf8",
          maxBuffer: 2 * 1024 * 1024,
        });
        return { stdout: res.stdout, stderr: res.stderr };
      });
  }

  /**
   * Locates the `claude` CLI binary across macOS, Linux, and Windows.
   */
  findClaudeBinary(): string | null {
    const explicit = process.env["BB_CLAUDE_CODE_EXECUTABLE"];
    if (explicit && fs.existsSync(explicit)) return explicit;

    const candidates: string[] = [];
    const pathEnv = process.env["PATH"] ?? "";
    const sep = this.platform === "win32" ? ";" : ":";
    const names =
      this.platform === "win32" ? ["claude.exe", "claude.cmd", "claude.bat"] : ["claude"];

    for (const dir of pathEnv.split(sep).filter(Boolean)) {
      for (const name of names) {
        candidates.push(path.join(dir, name));
      }
    }

    if (this.platform === "win32") {
      const localAppData = process.env["LOCALAPPDATA"] ?? path.join(this.homeDir, "AppData", "Local");
      const appData = process.env["APPDATA"] ?? path.join(this.homeDir, "AppData", "Roaming");
      candidates.push(
        path.join(this.homeDir, ".local", "bin", "claude.exe"),
        path.join(localAppData, "Programs", "claude", "claude.exe"),
        path.join(appData, "npm", "claude.cmd"),
      );
    } else {
      candidates.push(
        path.join(this.homeDir, ".local", "bin", "claude"),
        "/opt/homebrew/bin/claude",
        "/usr/local/bin/claude",
        "/usr/bin/claude",
      );
    }

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // continue
      }
    }
    return null;
  }

  /**
   * Queries `claude auth status` for a given account slot (`configDir = null` for system `~/.claude`).
   */
  async readAuthStatus(
    claudePath: string,
    configDir: string | null,
  ): Promise<ClaudeAuthStatusInfo> {
    const env = cleanClaudeEnv(process.env, configDir);
    try {
      const { stdout } = await this.execImpl(claudePath, ["auth", "status"], {
        env,
        timeout: CLI_TIMEOUT_MS,
      });
      return this.parseAuthStatusJson(stdout);
    } catch (err) {
      // `claude auth status` exits 1 when logged out, still printing JSON on stdout!
      const maybeStdout =
        err && typeof err === "object" && "stdout" in err && typeof err.stdout === "string"
          ? err.stdout
          : "";
      if (maybeStdout.trim()) {
        return this.parseAuthStatusJson(maybeStdout);
      }
      return { loggedIn: false, email: null, plan: null, authMethod: null };
    }
  }

  private parseAuthStatusJson(stdout: string): ClaudeAuthStatusInfo {
    const start = stdout.indexOf("{");
    const end = stdout.lastIndexOf("}");
    if (start < 0 || end <= start) {
      return { loggedIn: false, email: null, plan: null, authMethod: null };
    }
    try {
      const parsed = JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>;
      const loggedIn = parsed["loggedIn"] === true;
      const email = typeof parsed["email"] === "string" && parsed["email"].trim() ? parsed["email"].trim() : null;
      const planTier = typeof parsed["planTier"] === "string" ? parsed["planTier"].trim() : "";
      const subType = typeof parsed["subscriptionType"] === "string" ? parsed["subscriptionType"].trim() : "";
      const plan = planTier || subType || null;
      const authMethod = typeof parsed["authMethod"] === "string" ? parsed["authMethod"] : null;
      return { loggedIn, email, plan, authMethod };
    } catch {
      return { loggedIn: false, email: null, plan: null, authMethod: null };
    }
  }

  /**
   * Reads the stored OAuth access token for a Claude config dir without mutating or rotating it.
   */
  async readAccessToken(configDir: string | null): Promise<{
    accessToken: string;
    expiresAt: number | null;
  } | null> {
    let raw: string | null = null;

    if (this.platform === "darwin") {
      const service = claudeKeychainService(configDir);
      try {
        const { stdout } = await this.execImpl(
          "/usr/bin/security",
          ["find-generic-password", "-a", this.username, "-w", "-s", service],
          { timeout: 8000 },
        );
        raw = stdout.trim();
      } catch {
        raw = null;
      }
    }

    // Fallback or Linux/Windows file store: `<configDir>/.credentials.json`
    if (!raw) {
      const dir = configDir ?? path.join(this.homeDir, ".claude");
      const credFile = path.join(dir, ".credentials.json");
      try {
        raw = fs.readFileSync(credFile, "utf8").trim();
      } catch {
        raw = null;
      }
    }

    if (!raw) return null;

    try {
      const parsed = JSON.parse(raw) as {
        claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
      };
      const accessToken = parsed?.claudeAiOauth?.accessToken;
      if (typeof accessToken !== "string" || !accessToken.trim()) return null;
      const expiresAt =
        typeof parsed?.claudeAiOauth?.expiresAt === "number"
          ? parsed.claudeAiOauth.expiresAt
          : null;
      return { accessToken: accessToken.trim(), expiresAt };
    } catch {
      return null;
    }
  }

  /**
   * Deletes the macOS Keychain item for an isolated `CLAUDE_CONFIG_DIR` when removing a slot.
   * Never deletes the default system `"Claude Code-credentials"` entry.
   */
  async deleteIsolatedKeychainEntry(configDir: string): Promise<void> {
    if (this.platform !== "darwin") return;
    const service = claudeKeychainService(configDir);
    try {
      await this.execImpl(
        "/usr/bin/security",
        ["delete-generic-password", "-a", this.username, "-s", service],
        { timeout: 8000 },
      );
    } catch {
      // Ignore if item does not exist
    }
  }

  /**
   * Fetches live 5-hour and weekly usage quotas from Anthropic's OAuth usage endpoint.
   */
  async fetchUsage(configDir: string | null): Promise<ParsedAnthropicUsage | null> {
    const tokenInfo = await this.readAccessToken(configDir);
    if (!tokenInfo) return null;
    if (tokenInfo.expiresAt !== null && tokenInfo.expiresAt <= Date.now() + 5_000) {
      // Avoid calling with an already-expired access token; let Claude Code refresh it on next turn.
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(ANTHROPIC_USAGE_URL, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${tokenInfo.accessToken}`,
          "anthropic-beta": ANTHROPIC_OAUTH_BETA,
          "User-Agent": "bb-plugin-claude-pool/0.1.0",
        },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as unknown;
      return parseAnthropicUsage(payload);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
