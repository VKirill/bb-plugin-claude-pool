import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createEmptyPoolState,
  SHARED_CLAUDE_ENTRIES,
  type PoolState,
} from "../models/pool-types.ts";

export interface PoolStoreOptions {
  homeDir?: string;
  poolDir?: string;
  platform?: NodeJS.Platform;
}

export class PoolStore {
  readonly homeDir: string;
  readonly systemClaudeDir: string;
  readonly systemClaudeJsonPath: string;
  readonly poolDir: string;
  readonly accountsDir: string;
  readonly statePath: string;
  readonly platform: NodeJS.Platform;

  constructor(opts: PoolStoreOptions = {}) {
    this.homeDir = opts.homeDir ?? os.homedir();
    this.systemClaudeDir = path.join(this.homeDir, ".claude");
    this.systemClaudeJsonPath = path.join(this.homeDir, ".claude.json");
    this.poolDir = opts.poolDir ?? path.join(this.homeDir, ".claude-pool");
    this.accountsDir = path.join(this.poolDir, "accounts");
    this.statePath = path.join(this.poolDir, "pool.json");
    this.platform = opts.platform ?? process.platform;
  }

  ensurePoolDirs(): void {
    fs.mkdirSync(this.accountsDir, { recursive: true, mode: 0o700 });
  }

  slotDir(accountId: string): string {
    return path.join(this.accountsDir, accountId);
  }

  load(): PoolState {
    try {
      const raw = fs.readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PoolState>;
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.accounts)) {
        return createEmptyPoolState();
      }
      return {
        version: 1,
        cursor: typeof parsed.cursor === "number" && parsed.cursor >= 0 ? Math.floor(parsed.cursor) : 0,
        accounts: parsed.accounts,
        threads: parsed.threads && typeof parsed.threads === "object" ? parsed.threads : {},
      };
    } catch {
      return createEmptyPoolState();
    }
  }

  save(state: PoolState): void {
    this.ensurePoolDirs();
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, this.statePath);
  }

  /**
   * Ensures an isolated `CLAUDE_CONFIG_DIR` slot exists, shares the user's
   * `projects/` (conversation history), settings, skills, hooks, plugins, commands,
   * agents, rules, and `CLAUDE.md` via symlinks, and mirrors `mcpServers` from
   * `~/.claude.json` without ever copying `oauthAccount` or `userID`.
   */
  prepareIsolatedSlot(configDir: string): { linked: string[]; warnings: string[] } {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const linked: string[] = [];
    const warnings: string[] = [];

    // Always ensure `~/.claude/projects` exists so symlinking works even on a fresh install
    try {
      fs.mkdirSync(path.join(this.systemClaudeDir, "projects"), { recursive: true });
    } catch {
      // Ignore if system claude dir cannot be created
    }

    for (const entry of SHARED_CLAUDE_ENTRIES) {
      const sourcePath = path.join(this.systemClaudeDir, entry);
      const targetPath = path.join(configDir, entry);

      if (!fs.existsSync(sourcePath)) continue;
      if (this.pathExistsOrSymlink(targetPath)) continue;

      try {
        const stat = fs.statSync(sourcePath);
        if (stat.isDirectory()) {
          const linkType = this.platform === "win32" ? "junction" : "dir";
          fs.symlinkSync(sourcePath, targetPath, linkType);
          linked.push(entry);
        } else {
          try {
            fs.symlinkSync(sourcePath, targetPath, "file");
            linked.push(entry);
          } catch (err) {
            if (this.platform === "win32") {
              fs.copyFileSync(sourcePath, targetPath);
              linked.push(entry);
            } else {
              throw err;
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Could not link ${entry}: ${msg}`);
      }
    }

    this.syncMcpServersToSlot(configDir);
    return { linked, warnings };
  }

  /**
   * Mirrors `mcpServers` from `~/.claude.json` into `<slot>/.claude.json` while
   * keeping all account-specific fields (`oauthAccount`, `userID`, etc.) strictly isolated.
   */
  syncMcpServersToSlot(configDir: string): void {
    let sourceMcpServers: Record<string, unknown> | null = null;
    try {
      const raw = fs.readFileSync(this.systemClaudeJsonPath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && parsed["mcpServers"] && typeof parsed["mcpServers"] === "object") {
        sourceMcpServers = parsed["mcpServers"] as Record<string, unknown>;
      }
    } catch {
      return;
    }
    if (!sourceMcpServers) return;

    const slotJsonPath = path.join(configDir, ".claude.json");
    let slotData: Record<string, unknown> = {};
    try {
      const rawSlot = fs.readFileSync(slotJsonPath, "utf8");
      const parsed = JSON.parse(rawSlot) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        slotData = parsed;
      }
    } catch {
      slotData = { hasCompletedOnboarding: true };
    }

    const currentSerialized = JSON.stringify(slotData["mcpServers"] ?? null);
    const nextSerialized = JSON.stringify(sourceMcpServers);
    if (currentSerialized === nextSerialized) return;

    slotData["mcpServers"] = sourceMcpServers;
    try {
      const tmpPath = `${slotJsonPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(slotData, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmpPath, slotJsonPath);
    } catch {
      // Non-fatal: slot still works without mirrored MCP config
    }
  }

  /**
   * Removes an isolated slot directory safely (never follows symlinks into `~/.claude`).
   */
  removeIsolatedSlot(configDir: string): void {
    const resolvedSlot = path.resolve(configDir);
    const resolvedAccountsRoot = path.resolve(this.accountsDir);
    if (!resolvedSlot.startsWith(`${resolvedAccountsRoot}${path.sep}`)) {
      return;
    }
    if (!this.pathExistsOrSymlink(resolvedSlot)) return;
    // Unlink symlinks inside slot first so nothing outside the slot is ever touched
    try {
      for (const name of fs.readdirSync(resolvedSlot)) {
        const child = path.join(resolvedSlot, name);
        try {
          const lst = fs.lstatSync(child);
          if (lst.isSymbolicLink()) {
            fs.unlinkSync(child);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    fs.rmSync(resolvedSlot, { recursive: true, force: true });
  }

  private pathExistsOrSymlink(targetPath: string): boolean {
    try {
      fs.lstatSync(targetPath);
      return true;
    } catch {
      return false;
    }
  }
}
