import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExecutionMode } from "../domain/types.ts";

export interface T3PairingCredential {
  readonly serverUrl: string;
  readonly accessToken: string;
  readonly environmentLabel?: string;
  readonly serverVersion?: string;
  readonly scope?: string;
  readonly expiresAt?: string;
  readonly pairedAt: string;
}

export interface LaunchThreadInput {
  readonly title: string;
  readonly prompt: string;
  readonly mode?: ExecutionMode;
  /** Main project checkout root. */
  readonly projectRoot: string;
  /** Optional isolated worktree path (bound explicitly via `existing_worktree` when paired). */
  readonly worktreePath: string | null;
  readonly branchName: string | null;
}

export interface LaunchThreadResult {
  readonly threadId: string;
  readonly url: string | null;
  /** Actual worktree path confirmed by T3 Code's projection (NEVER blindly echoed from request). */
  readonly verifiedWorktreePath: string | null;
}

export type RemoteThreadStatus = "running" | "waiting_input" | "idle" | "failed" | "not_found" | "unknown";

export interface T3ProjectScript {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly icon: "play" | "test" | "lint" | "configure" | "build" | "debug";
  readonly runOnWorktreeCreate: boolean;
  readonly runOnSettle?: boolean;
  readonly stopOnSettle?: boolean;
  readonly async?: boolean;
  readonly previewUrl?: string;
  readonly autoOpenPreview?: boolean;
}

export interface T3CodeProject {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly scripts: readonly T3ProjectScript[];
  readonly archived: boolean;
}

export interface T3Bridge {
  readonly mode: "paired" | "cli" | "mock";
  readonly serverUrl: string | null;
  launchThread(input: LaunchThreadInput): Promise<LaunchThreadResult>;
  sendThreadMessage(input: { readonly threadId: string; readonly message: string }): Promise<void>;
  stopThread(
    threadId: string,
    options?: { readonly force?: boolean },
  ): Promise<{ readonly stopped: boolean; readonly outcome?: string; readonly detail?: string }>;
  getThreadStatus(threadId: string): Promise<RemoteThreadStatus>;
  listProjects?(): Promise<readonly T3CodeProject[]>;
  upsertProjectScript?(
    projectId: string,
    script: T3ProjectScript,
    existingScripts: readonly T3ProjectScript[],
  ): Promise<void>;
  removeProjectScript?(
    projectId: string,
    scriptId: string,
    existingScripts: readonly T3ProjectScript[],
  ): Promise<void>;
}

const ORCHESTRATION_PROTOCOL_VERSION = "2";
const ORCHESTRATION_PROTOCOL_HEADER = "x-t3-orchestration-protocol";
const DEFAULT_T3_SCOPES = "orchestration:read orchestration:operate settings:write";

export function defaultAuthPath(): string {
  const base =
    process.platform === "win32"
      ? (process.env["APPDATA"] ?? join(homedir(), "AppData", "Roaming"))
      : (process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"));
  return join(base, "t3-board", "auth.json");
}

export function loadPairingCredential(path = defaultAuthPath()): T3PairingCredential | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T3PairingCredential;
  } catch {
    return null;
  }
}

export function savePairingCredential(
  cred: T3PairingCredential,
  path = defaultAuthPath(),
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cred, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }
}

/**
 * RFC 8693 OAuth token exchange matching T3 Code v0.1.16 (`POST /oauth/token`, `application/x-www-form-urlencoded`).
 */
export async function pairWithT3Code(
  pairUrlOrToken: string,
  explicitServerUrl?: string,
  options?: { readonly fetchImpl?: typeof fetch; readonly authPath?: string },
): Promise<T3PairingCredential> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  let serverUrl = explicitServerUrl ?? "http://127.0.0.1:3773";
  let token = pairUrlOrToken.trim();

  if (token.startsWith("http://") || token.startsWith("https://")) {
    const parsed = new URL(token);
    serverUrl = `${parsed.protocol}//${parsed.host}`;
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
    token = hashParams.get("token") ?? parsed.searchParams.get("token") ?? "";
  }
  if (!token) {
    throw new Error("Pairing token not found. Pass a full T3 Code pairing URL (`.../pair#token=...`).");
  }

  const descRes = await fetchImpl(`${serverUrl}/.well-known/t3/environment`);
  if (!descRes.ok) {
    throw new Error(`T3 Code server unreachable at ${serverUrl} (${descRes.status})`);
  }
  const desc = (await descRes.json()) as { readonly label?: string; readonly serverVersion?: string };

  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: token,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    scope: DEFAULT_T3_SCOPES,
    client_label: "t3-board",
    client_device_type: "desktop",
    client_os: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux",
  });

  const tokenRes = await fetchImpl(`${serverUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!tokenRes.ok) {
    throw new Error(`T3 Code token exchange failed (${tokenRes.status}).`);
  }
  const exchanged = (await tokenRes.json()) as {
    readonly access_token?: string;
    readonly accessToken?: string;
    readonly expires_in?: number;
    readonly scope?: string;
  };
  const accessToken = exchanged.access_token ?? exchanged.accessToken;
  if (!accessToken) {
    throw new Error("T3 Code token exchange did not return an access token.");
  }

  const nowMs = Date.now();
  const expiresAt =
    typeof exchanged.expires_in === "number" && exchanged.expires_in > 0
      ? new Date(nowMs + exchanged.expires_in * 1000).toISOString()
      : undefined;

  const cred: T3PairingCredential = {
    serverUrl,
    accessToken,
    environmentLabel: desc.label,
    serverVersion: desc.serverVersion,
    scope: exchanged.scope ?? DEFAULT_T3_SCOPES,
    ...(expiresAt ? { expiresAt } : {}),
    pairedAt: new Date(nowMs).toISOString(),
  };
  savePairingCredential(cred, options?.authPath);
  return cred;
}

/**
 * Silently rotate an existing T3 Code access token before expiry via RFC 8693 self-exchange
 * (`subject_token_type: urn:ietf:params:oauth:token-type:access_token`).
 */
export async function refreshPairingCredential(
  cred: T3PairingCredential,
  options?: { readonly fetchImpl?: typeof fetch; readonly authPath?: string },
): Promise<T3PairingCredential> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: cred.accessToken,
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    scope: cred.scope ?? DEFAULT_T3_SCOPES,
    client_label: "t3-board",
    client_device_type: "desktop",
    client_os: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux",
  });

  const tokenRes = await fetchImpl(`${cred.serverUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!tokenRes.ok) {
    throw new Error(`T3 Code token refresh failed (${tokenRes.status}).`);
  }
  const exchanged = (await tokenRes.json()) as {
    readonly access_token?: string;
    readonly accessToken?: string;
    readonly expires_in?: number;
    readonly scope?: string;
  };
  const accessToken = exchanged.access_token ?? exchanged.accessToken;
  if (!accessToken) {
    throw new Error("T3 Code token refresh did not return an access token.");
  }

  const nowMs = Date.now();
  const expiresAt =
    typeof exchanged.expires_in === "number" && exchanged.expires_in > 0
      ? new Date(nowMs + exchanged.expires_in * 1000).toISOString()
      : cred.expiresAt;

  const rotated: T3PairingCredential = {
    ...cred,
    accessToken,
    scope: exchanged.scope ?? cred.scope,
    ...(expiresAt ? { expiresAt } : {}),
    pairedAt: new Date(nowMs).toISOString(),
  };
  savePairingCredential(rotated, options?.authPath);
  return rotated;
}

/**
 * Parse pairing info from `t3 pair` CLI output:
 * - `Pairing URL: https://.../pair#token=...`
 * - `Pairing with <label> (<localOrigin>).` + `Token: <token>` (crucial fallback on remote Linux/Tailscale hosts!)
 */
export function parsePairCliOutput(output: string): {
  readonly pairingUrl: string | null;
  readonly localOrigin: string | null;
  readonly token: string | null;
} {
  const clean = output.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
  const urlMatch =
    /Pairing URL:\s*(https?:\/\/[^\s"'<>]+)/i.exec(clean) ??
    /(https?:\/\/[^\s"'<>]+(?:#[^\s"'<>]*token=|[^\s"'<>]*[?&]token=)[^\s"'<>]+)/i.exec(clean);
  const originMatch = /Pairing with .+?\((https?:\/\/[^\s)]+)\)/i.exec(clean);
  const tokenMatch = /^Token:\s*(\S+)/im.exec(clean);
  return {
    pairingUrl: urlMatch?.[1] ?? null,
    localOrigin: originMatch?.[1] ?? null,
    token: tokenMatch?.[1] ?? null,
  };
}

/** Extract a T3 pairing URL (`http(s)://.../pair#token=...` or `?token=...`) from `t3 pair` CLI output. */
export function extractPairingUrlFromCliOutput(output: string): string | null {
  return parsePairCliOutput(output).pairingUrl;
}

/**
 * Zero-copy-paste local auto-pairing via the official `t3 pair` CLI command
 * (`shell: false`, least-privilege `orchestration:read`, `orchestration:operate`, `settings:write`).
 * On remote Linux / Tailscale hosts where the public Pairing URL may not hairpin locally,
 * automatically falls back to the server's local `origin` + `token` printed by `t3 pair`!
 */
export async function autoPairWithLocalT3Code(options?: {
  readonly fetchImpl?: typeof fetch;
  readonly authPath?: string;
  readonly runPairCli?: () => Promise<string>;
}): Promise<T3PairingCredential> {
  const cliOut = options?.runPairCli
    ? await options.runPairCli()
    : await runOfficialT3PairCli();
  const parsed = parsePairCliOutput(cliOut);
  if (!parsed.pairingUrl && !(parsed.localOrigin && parsed.token)) {
    throw new Error(
      "Could not extract a pairing URL or token from `t3 pair` output. Make sure T3 Code is running on this host.",
    );
  }

  // Prefer direct localOrigin + token on this host when available (avoids Tailscale/LAN hairpin failures on remote Linux!)
  if (parsed.localOrigin && parsed.token) {
    try {
      return await pairWithT3Code(parsed.token, parsed.localOrigin, {
        fetchImpl: options?.fetchImpl,
        authPath: options?.authPath,
      });
    } catch (localErr) {
      if (!parsed.pairingUrl) throw localErr;
    }
  }

  return pairWithT3Code(parsed.pairingUrl!, undefined, {
    fetchImpl: options?.fetchImpl,
    authPath: options?.authPath,
  });
}

async function runOfficialT3PairCli(): Promise<string> {
  const defaultBaseDir = process.env["T3CODE_HOME"] ?? join(homedir(), ".t3");
  const baseArgs = [
    "pair",
    "--scope",
    "orchestration:read",
    "--scope",
    "orchestration:operate",
    "--scope",
    "settings:write",
    "--label",
    "T3 Board",
  ];
  // Pass `--base-dir ~/.t3` explicitly so running inside a repo/worktree that has a local `.t3/`
  // directory doesn't trick `t3 pair` into looking in `<cwd>/.t3` instead of the running server!
  try {
    return await execT3PairWithArgs([...baseArgs, "--base-dir", defaultBaseDir]);
  } catch (primaryErr) {
    // Fallback without `--base-dir` in case the user is intentionally running a cwd-scoped dev server
    try {
      return await execT3PairWithArgs(baseArgs);
    } catch {
      throw primaryErr;
    }
  }
}

async function execT3PairWithArgs(cliArgs: readonly string[]): Promise<string> {
  const launcher = resolveT3CliLauncher();
  if (!launcher) {
    throw new Error("Could not locate the `t3` CLI executable. Ensure T3 Code is installed.");
  }
  const command = launcher.command;
  const fullArgs = [...launcher.prefixArgs, ...cliArgs];
  const env = launcher.env;

  return new Promise<string>((resolveOut, rejectOut) => {
    const child = spawn(command, fullArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { err += String(d); });
    child.on("error", (e) =>
      rejectOut(new Error(`Failed to run \`${command} pair\`: ${e.message}`)),
    );
    child.on("close", (code) => {
      if (code !== 0) {
        const cleanErr = err
          .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
          .replace(/token[=:]\s*\S+/gi, "token=[REDACTED]")
          .trim()
          .slice(0, 240);
        rejectOut(
          new Error(
            `\`${command} pair\` exited with code ${code ?? "unknown"}${cleanErr ? `: ${cleanErr}` : ""}`,
          ),
        );
      } else {
        resolveOut(out + (err ? `\n${err}` : ""));
      }
    });
  });
}

/**
 * Pick the runtime mode for a launched agent thread. Fails closed: if T3 Code's config could not be
 * read we refuse to launch, and if no default is configured we use supervised `approval-required`
 * rather than silently granting `full-access`.
 */
export function resolveRuntimeMode(
  cfg: { readonly settings?: { readonly defaultRuntimeMode?: string | null } } | null | undefined,
  configErrMsg: string | null,
): string {
  if (!cfg) {
    throw new Error(
      `Refusing to launch agent: could not read T3 Code runtime settings${configErrMsg ? ` (server.getConfig failed: ${configErrMsg})` : ""}. Check that T3 Code is running and retry.`,
    );
  }
  return cfg.settings?.defaultRuntimeMode || "approval-required";
}

/**
 * A T3 RPC that timed out: the server may still have acted on it (e.g. created the thread),
 * so callers must treat the outcome as unknown rather than as a clean failure.
 */
export class T3LaunchTimeoutError extends Error {
  override readonly name = "T3LaunchTimeoutError";
}

export function normalizeFsPath(p: string): string {
  let abs = resolve(p);
  if (existsSync(abs)) {
    try {
      abs = realpathSync(abs);
    } catch {
      // Keep resolved path if realpath fails
    }
  }
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/**
 * Resolve the `t3` CLI across Windows, WSL, macOS, and remote Linux (even in non-login shells
 * where `~/.t3/bin`, `~/.local/bin`, or `/opt/homebrew/bin` may not be in PATH).
 */
export function resolvePosixT3Executable(): string {
  const envPath = process.env["T3CODE_CLI_PATH"];
  if (envPath && existsSync(envPath)) return envPath;
  try {
    const found = execFileSync("which", ["t3"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (found) return found;
  } catch {
    // Check standard install paths next
  }
  const knownLocations = [
    join(homedir(), ".t3", "bin", "t3"),
    join(homedir(), ".t3", "current", "t3"),
    join(homedir(), ".local", "bin", "t3"),
    "/opt/homebrew/bin/t3",
    "/usr/local/bin/t3",
  ];
  for (const loc of knownLocations) {
    if (existsSync(loc)) return loc;
  }
  return "t3";
}

export function resolveT3CliLauncher(): {
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly env: Record<string, string | undefined>;
} | null {
  if (process.platform === "win32") {
    return resolveWindowsT3Launcher();
  }
  return {
    command: resolvePosixT3Executable(),
    prefixArgs: [],
    env: { ...process.env },
  };
}

/**
 * Resolve Windows `t3.cmd` wrapper into a direct executable + entrypoint (`shell: false`),
 * eliminating `cmd.exe` shell metacharacter / `%VAR%` expansion on issue titles.
 */
export function resolveWindowsT3Launcher(): {
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly env: Record<string, string | undefined>;
} | null {
  if (process.platform !== "win32") return null;
  const candidates: string[] = [];
  try {
    const out = execFileSync("where.exe", ["t3"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) candidates.push(trimmed);
    }
  } catch {
    // Fallback to standard desktop install location
  }
  const defaultCmd = join(homedir(), ".t3", "bin", "t3.cmd");
  if (existsSync(defaultCmd)) candidates.push(defaultCmd);

  for (const cmdPath of candidates) {
    if (!cmdPath.toLowerCase().endsWith(".cmd") && !cmdPath.toLowerCase().endsWith(".bat")) {
      return { command: cmdPath, prefixArgs: [], env: { ...process.env } };
    }
    if (!existsSync(cmdPath)) continue;
    try {
      const text = readFileSync(cmdPath, "utf8");
      // Matches `"C:\...\T3 Code (Beta).exe" "C:\...\bin.mjs" %*`
      const m = /^"([^"]+\.exe)"\s+"([^"]+\.m?js)"\s+%\*/im.exec(text);
      if (m?.[1] && m[2] && existsSync(m[1])) {
        return {
          command: m[1],
          prefixArgs: [m[2]],
          env: {
            ...process.env,
            T3CODE_CLI_PATH: cmdPath,
            T3CODE_HOME: process.env["T3CODE_HOME"] ?? join(homedir(), ".t3"),
            ELECTRON_RUN_AS_NODE: "1",
            T3CODE_DESKTOP_CLI_LAUNCHER: "1",
          },
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

interface T3ModelSelection {
  readonly instanceId?: string;
  readonly provider?: string;
  readonly model: string;
  readonly options?: Record<string, unknown>;
}

/**
 * Live T3 Code v0.1.16 bridge:
 * 1. Paired mode (`auth.json` present):
 *    - Resolves project + default model via `GET /api/orchestration/shell` (`x-t3-orchestration-protocol: 2`).
 *    - Mints RPC ticket via `POST /api/auth/websocket-ticket` (`{ use: "rpc" }`) and connects to `/ws?ticket=...&orchestrationProtocol=2`.
 *    - Dispatches `orchestration.launchThread` with `commandId`, `modelSelection`, `runtimeMode`, `interactionMode`,
 *      `workspaceStrategy: { type: "existing_worktree", worktreePath, branch }`, and `initialMessage: { text, attachments: [] }`.
 *    - Verifies `projection.thread.worktreePath` from the response (never trusts unverified paths).
 *    - Interrupts threads via `orchestration.forceStopThread` and confirms `outcome` is `"killed"` or `"released"`.
 *    - Polls thread status via `GET /api/orchestration/threads/:threadId` (`x-t3-orchestration-protocol: 2`).
 * 2. Unpaired CLI fallback:
 *    - Refuses worktree builds (cannot bind `existing_worktree` safely without pairing).
 *    - Spawns the direct T3 binary with `shell: false` (zero `cmd.exe` expansion!) and passes prompt via stdin (`-`).
 */
const REFRESH_SKEW_MS = 5 * 60 * 1000;

export class LiveT3Bridge implements T3Bridge {
  private readonly explicitCred: T3PairingCredential | null | undefined;
  private readonly authPath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultModelSelection?: T3ModelSelection;
  private readonly autoPairEnabled: boolean;
  private readonly runPairCli?: () => Promise<string>;
  private authRefreshInFlight: Promise<T3PairingCredential | null> | null = null;
  lastAuthError: string | null = null;

  constructor(options?: {
    readonly credential?: T3PairingCredential | null;
    readonly authPath?: string;
    readonly fetchImpl?: typeof fetch;
    readonly defaultModelSelection?: T3ModelSelection;
    readonly autoPair?: boolean;
    readonly runPairCli?: () => Promise<string>;
  }) {
    this.explicitCred = options?.credential;
    this.authPath = options?.authPath ?? defaultAuthPath();
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.defaultModelSelection = options?.defaultModelSelection;
    this.autoPairEnabled = options?.autoPair ?? options?.credential === undefined;
    this.runPairCli = options?.runPairCli;
  }

  private getCred(): T3PairingCredential | null {
    if (this.explicitCred !== undefined) return this.explicitCred;
    return loadPairingCredential(this.authPath);
  }

  private isNearExpiry(cred: T3PairingCredential): boolean {
    if (!cred.expiresAt) return false;
    const expMs = Date.parse(cred.expiresAt);
    return Number.isFinite(expMs) && expMs - Date.now() <= REFRESH_SKEW_MS;
  }

  private hasRequiredScopes(cred: T3PairingCredential): boolean {
    if (!cred.scope) return false;
    const granted = new Set(cred.scope.split(/\s+/).filter(Boolean));
    return DEFAULT_T3_SCOPES.split(" ").every((s) => granted.has(s));
  }

  /**
   * Ensure we hold a valid, non-expired T3 Code Bearer token with all required scopes:
   * 1. Rotates silently via `/oauth/token` if near expiry.
   * 2. Auto-pairs via the official local `t3 pair` CLI if missing, expired, or missing scopes.
   */
  async ensureValidCredential(forceRefresh = false): Promise<T3PairingCredential | null> {
    if (this.explicitCred !== undefined) return this.explicitCred;
    const current = loadPairingCredential(this.authPath);
    const needsScopeUpgrade = current !== null && !this.hasRequiredScopes(current);
    if (current && !forceRefresh && !needsScopeUpgrade && !this.isNearExpiry(current)) {
      return current;
    }
    if (this.authRefreshInFlight) return this.authRefreshInFlight;
    this.authRefreshInFlight = (async () => {
      try {
        if (current && !needsScopeUpgrade) {
          try {
            return await refreshPairingCredential(current, {
              fetchImpl: this.fetchImpl,
              authPath: this.authPath,
            });
          } catch {
            // Fall through to local auto-pair if refresh failed (e.g. token expired while offline)
          }
        }
        if (!this.autoPairEnabled) return current;
        try {
          const fresh = await autoPairWithLocalT3Code({
            fetchImpl: this.fetchImpl,
            authPath: this.authPath,
            runPairCli: this.runPairCli,
          });
          this.lastAuthError = null;
          return fresh;
        } catch (err) {
          this.lastAuthError = err instanceof Error ? err.message : String(err);
          return current;
        }
      } finally {
        this.authRefreshInFlight = null;
      }
    })();
    return this.authRefreshInFlight;
  }

  get mode(): "paired" | "cli" {
    return this.getCred() ? "paired" : "cli";
  }

  get serverUrl(): string | null {
    return this.getCred()?.serverUrl ?? null;
  }

  async launchThread(input: LaunchThreadInput): Promise<LaunchThreadResult> {
    const cred = await this.ensureValidCredential();
    if (cred) {
      return this.launchViaWsRpc(cred, input);
    }
    if (input.worktreePath) {
      throw new Error(
        "Isolated worktree builds require T3 Code pairing (`t3-board pair`) so the thread binds explicitly to `existing_worktree`.",
      );
    }
    return this.launchViaStdinCli(input);
  }

  async sendThreadMessage(input: { readonly threadId: string; readonly message: string }): Promise<void> {
    const cred = await this.ensureValidCredential();
    if (!cred) {
      throw new Error("T3 Code pairing is required to reply to or resume an existing thread.");
    }
    await this.callWsRpc(cred, "orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId: `cmd-${randomUUID()}`,
      threadId: input.threadId,
      messageId: `msg-${randomUUID()}`,
      text: input.message,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
  }

  /**
   * Graceful stop by default (`thread.stop` via `orchestration.dispatchCommand`) so the thread
   * and provider session remain cleanly resumable instead of being brutally force-killed.
   * Escalates to `orchestration.forceStopThread` only when `options.force` is true (e.g. Retry Stop on orphaned).
   */
  async stopThread(
    threadId: string,
    options?: { readonly force?: boolean },
  ): Promise<{ readonly stopped: boolean; readonly outcome?: string; readonly detail?: string }> {
    const cred = await this.ensureValidCredential();
    if (!cred) {
      return {
        stopped: false,
        detail: "Not paired with T3 Code — cannot remotely interrupt the running thread. Stop it in T3 Code directly.",
      };
    }

    if (!options?.force) {
      try {
        await this.callWsRpc(cred, "orchestration.dispatchCommand", {
          type: "thread.stop",
          commandId: `cmd-${randomUUID()}`,
          threadId,
          reason: "Stopped from T3 Board",
        });
        return { stopped: true, outcome: "graceful_stop" };
      } catch (err) {
        return {
          stopped: false,
          detail: `Graceful stop failed for thread ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    try {
      const res = (await this.callWsRpc(cred, "orchestration.forceStopThread", { threadId })) as {
        readonly outcome?: string;
        readonly sharedWithThreadIds?: readonly string[];
      };
      const outcome = res?.outcome ?? "unknown";
      if (outcome === "killed" || outcome === "released") {
        return { stopped: true, outcome };
      }
      return {
        stopped: false,
        outcome,
        detail:
          outcome === "shared"
            ? `Thread ${threadId} shares a runtime session with ${(res?.sharedWithThreadIds ?? []).join(", ")}; stop not confirmed.`
            : `Thread ${threadId} returned stop outcome "${outcome}"; interruption not yet confirmed.`,
      };
    } catch (err) {
      return {
        stopped: false,
        detail: `Failed to force stop T3 thread ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async getThreadStatus(threadId: string): Promise<RemoteThreadStatus> {
    const cred = await this.ensureValidCredential();
    if (!cred) return "unknown";
    try {
      let res = await this.fetchImpl(
        `${cred.serverUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}`,
        {
          headers: {
            Authorization: `Bearer ${cred.accessToken}`,
            [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
          },
        },
      );
      if (res.status === 401) {
        const refreshed = await this.ensureValidCredential(true);
        if (!refreshed) return "unknown";
        res = await this.fetchImpl(
          `${refreshed.serverUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}`,
          {
            headers: {
              Authorization: `Bearer ${refreshed.accessToken}`,
              [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
            },
          },
        );
      }
      if (res.status === 404) return "not_found";
      if (!res.ok) return "unknown";

      const snap = (await res.json()) as {
        readonly projection?: {
          readonly runs?: readonly { readonly status?: string }[];
          readonly runtimeRequests?: readonly { readonly blocking?: boolean; readonly userOnly?: boolean }[];
        };
      };
      const proj = snap.projection;
      if (!proj) return "unknown";

      if ((proj.runtimeRequests ?? []).some((r) => r.blocking !== false)) {
        return "waiting_input";
      }

      const runs = proj.runs ?? [];
      const latestRun = runs[runs.length - 1];
      if (!latestRun?.status) return "idle";

      switch (latestRun.status) {
        case "preparing":
        case "queued":
        case "starting":
        case "running":
          return "running";
        case "waiting":
          return "waiting_input";
        case "failed":
          return "failed";
        case "completed":
        case "interrupted":
        case "cancelled":
        case "rolled_back":
          return "idle";
        default:
          return "unknown";
      }
    } catch {
      return "unknown";
    }
  }

  /** List all non-archived projects registered in the paired T3 Code instance. */
  async listProjects(): Promise<readonly T3CodeProject[]> {
    const cred = await this.ensureValidCredential();
    if (!cred) return [];
    let res = await this.fetchImpl(`${cred.serverUrl}/api/orchestration/shell`, {
      headers: {
        Authorization: `Bearer ${cred.accessToken}`,
        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
      },
    });
    if (res.status === 401) {
      const refreshed = await this.ensureValidCredential(true);
      if (!refreshed) return [];
      res = await this.fetchImpl(`${refreshed.serverUrl}/api/orchestration/shell`, {
        headers: {
          Authorization: `Bearer ${refreshed.accessToken}`,
          [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
        },
      });
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch T3 Code projects (${res.status}).`);
    }
    const snap = (await res.json()) as {
      readonly projects?: readonly {
        readonly id?: string;
        readonly title?: string;
        readonly workspaceRoot?: string;
        readonly scripts?: readonly T3ProjectScript[];
        readonly archivedAt?: string | null;
      }[];
    };
    const out: T3CodeProject[] = [];
    for (const p of snap.projects ?? []) {
      if (!p.id || !p.workspaceRoot) continue;
      out.push({
        id: p.id,
        title: p.title ?? p.workspaceRoot,
        workspaceRoot: p.workspaceRoot,
        scripts: Array.isArray(p.scripts) ? p.scripts : [],
        archived: Boolean(p.archivedAt),
      });
    }
    return out;
  }

  /** Upsert a project script via T3 Code v0.1.16 `projects.mutate` (`project.update`). */
  async upsertProjectScript(
    projectId: string,
    script: T3ProjectScript,
    existingScripts: readonly T3ProjectScript[],
  ): Promise<void> {
    const cred = await this.ensureValidCredential();
    if (!cred) {
      throw new Error("Could not pair with T3 Code. Make sure T3 Code Desktop is running or run `t3-board pair <url>`.");
    }
    const filtered = existingScripts.filter((s) => s.id !== script.id && s.name !== script.name);
    await this.callWsRpc(cred, "projects.mutate", {
      type: "project.update",
      commandId: `cmd-${randomUUID()}`,
      projectId,
      scripts: [...filtered, script],
    });
  }

  /** Remove a script by ID via T3 Code v0.1.16 `projects.mutate` (`project.update`). */
  async removeProjectScript(
    projectId: string,
    scriptId: string,
    existingScripts: readonly T3ProjectScript[],
  ): Promise<void> {
    const cred = await this.ensureValidCredential();
    if (!cred) {
      throw new Error("Could not pair with T3 Code. Make sure T3 Code Desktop is running or run `t3-board pair <url>`.");
    }
    const remaining = existingScripts.filter((s) => s.id !== scriptId);
    if (remaining.length === existingScripts.length) return;
    await this.callWsRpc(cred, "projects.mutate", {
      type: "project.update",
      commandId: `cmd-${randomUUID()}`,
      projectId,
      scripts: remaining,
    });
  }

  private async resolveProject(
    cred: T3PairingCredential,
    projectRoot: string,
  ): Promise<{
    readonly id: string;
    readonly modelSelection: T3ModelSelection;
    readonly runtimeMode: string;
    readonly environmentId: string | null;
  }> {
    const res = await this.fetchImpl(`${cred.serverUrl}/api/orchestration/shell`, {
      headers: {
        Authorization: `Bearer ${cred.accessToken}`,
        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
      },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch T3 Code shell snapshot (${res.status}).`);
    }
    const snap = (await res.json()) as {
      readonly projects?: readonly {
        readonly id: string;
        readonly workspaceRoot?: string;
        readonly defaultModelSelection?: T3ModelSelection | null;
      }[];
    };
    const target = normalizeFsPath(projectRoot);
    const match = (snap.projects ?? []).find(
      (p) => p.workspaceRoot && normalizeFsPath(p.workspaceRoot) === target,
    );
    if (!match) {
      throw new Error(`Project ${projectRoot} is not registered in T3 Code. Open it in T3 Code first.`);
    }

    let configErrMsg: string | null = null;
    const cfg = (await this.callWsRpc(cred, "server.getConfig", {}).catch((e) => {
      configErrMsg = e instanceof Error ? e.message : String(e);
      return null;
    })) as {
      readonly environment?: {
        readonly environmentId?: string;
      };
      readonly settings?: {
        readonly defaultModelSelection?: T3ModelSelection | null;
        readonly fallbackModelSelection?: T3ModelSelection | null;
        readonly defaultRuntimeMode?: string | null;
      };
      readonly providers?: readonly {
        readonly instanceId?: string;
        readonly enabled?: boolean;
        readonly status?: string;
        readonly ready?: boolean;
        readonly models?: readonly {
          readonly slug?: string;
          readonly id?: string;
          readonly isDefault?: boolean;
        }[];
      }[];
    } | null;

    let modelSelection =
      match.defaultModelSelection ??
      this.defaultModelSelection ??
      cfg?.settings?.defaultModelSelection ??
      cfg?.settings?.fallbackModelSelection ??
      null;

    if (!modelSelection) {
      const readyProv = (cfg?.providers ?? []).find(
        (p) =>
          p.enabled !== false &&
          (p.status === "ready" || p.ready === true) &&
          p.instanceId &&
          (p.models?.length ?? 0) > 0,
      );
      const chosenModel =
        readyProv?.models?.find((m) => m.isDefault) ?? readyProv?.models?.[0];
      const modelSlug = chosenModel?.slug ?? chosenModel?.id;
      if (readyProv?.instanceId && modelSlug) {
        modelSelection = { instanceId: readyProv.instanceId, model: modelSlug };
      }
    }
    if (!modelSelection) {
      throw new Error(
        `Project ${projectRoot} has no default model selection configured in T3 Code${configErrMsg ? ` (server.getConfig failed: ${configErrMsg})` : ""}. Select a default model in T3 Code first.`,
      );
    }

    const runtimeMode = resolveRuntimeMode(cfg, configErrMsg);
    const environmentId = cfg?.environment?.environmentId ?? null;
    return { id: match.id, modelSelection, runtimeMode, environmentId };
  }

  private async launchViaWsRpc(
    cred: T3PairingCredential,
    input: LaunchThreadInput,
  ): Promise<LaunchThreadResult> {
    const project = await this.resolveProject(cred, input.projectRoot);
    const mode = input.mode ?? "build";
    const payload: Record<string, unknown> = {
      commandId: `cmd-${randomUUID()}`,
      projectId: project.id,
      title: input.title,
      modelSelection: project.modelSelection,
      runtimeMode: project.runtimeMode,
      interactionMode: mode === "plan" ? "plan" : "default",
      workspaceStrategy: input.worktreePath
        ? {
            type: "existing_worktree",
            worktreePath: input.worktreePath,
            ...(input.branchName ? { branch: input.branchName } : {}),
          }
        : { type: "root" },
      initialMessage: {
        text: input.prompt,
        attachments: [],
      },
    };

    // Worktree-bound launches can take a while on the T3 side; a timeout here is ambiguous
    // (the thread may still be created), so it surfaces as T3LaunchTimeoutError.
    const result = (await this.callWsRpc(cred, "orchestration.launchThread", payload, 60_000)) as {
      readonly threadId?: string;
      readonly projection?: {
        readonly thread?: {
          readonly id?: string;
          readonly worktreePath?: string | null;
        };
      };
    };
    const threadId = result?.threadId ?? result?.projection?.thread?.id;
    if (!threadId) {
      throw new Error("T3 Code RPC orchestration.launchThread did not return a threadId.");
    }
    const verifiedWorktreePath = result?.projection?.thread?.worktreePath ?? null;
    const url = project.environmentId
      ? `${cred.serverUrl}/threads/${encodeURIComponent(project.environmentId)}/${encodeURIComponent(threadId)}`
      : null;
    return {
      threadId,
      url,
      verifiedWorktreePath,
    };
  }

  private async callWsRpc(
    cred: T3PairingCredential,
    tag: string,
    payload: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    let activeCred = cred;
    let ticketRes = await this.fetchImpl(`${activeCred.serverUrl}/api/auth/websocket-ticket`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeCred.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ use: "rpc" }),
    });
    if (ticketRes.status === 401) {
      const refreshed = await this.ensureValidCredential(true);
      if (refreshed) {
        activeCred = refreshed;
        ticketRes = await this.fetchImpl(`${activeCred.serverUrl}/api/auth/websocket-ticket`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${activeCred.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ use: "rpc" }),
        });
      }
    }
    if (!ticketRes.ok) {
      throw new Error(`Failed to mint T3 WebSocket ticket (${ticketRes.status}).`);
    }
    const { ticket } = (await ticketRes.json()) as { readonly ticket?: string };
    if (!ticket) throw new Error("T3 WebSocket ticket response missing ticket.");

    const wsBase = activeCred.serverUrl.replace(/^http/i, "ws");
    const wsUrl = `${wsBase}/ws?wsTicket=${encodeURIComponent(ticket)}&orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`;

    return new Promise((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(wsUrl);
      const reqId = randomUUID();
      const timeout = setTimeout(() => {
        ws.close();
        const msg = `T3 WS RPC ${tag} timed out.`;
        rejectPromise(tag === "orchestration.launchThread" ? new T3LaunchTimeoutError(msg) : new Error(msg));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ _tag: "Request", id: reqId, tag, payload, headers: [] }));
      });
      ws.addEventListener("message", (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            readonly id?: string;
            readonly requestId?: string;
            readonly _tag?: string;
            readonly exit?: { readonly _tag?: string; readonly value?: unknown; readonly cause?: unknown };
            readonly value?: unknown;
          };
          if ((msg.id ?? msg.requestId) !== reqId) return;
          clearTimeout(timeout);
          ws.close();
          if (msg.exit?._tag === "Success") return resolvePromise(msg.exit.value);
          if (msg.exit?._tag === "Failure") {
            const detail = msg.exit.cause ? `: ${JSON.stringify(msg.exit.cause).slice(0, 300)}` : "";
            return rejectPromise(new Error(`T3 WS RPC ${tag} failed${detail}`));
          }
          resolvePromise(msg.value ?? msg);
        } catch {
          // Ignore non-matching frames
        }
      });
      ws.addEventListener("error", () => {
        clearTimeout(timeout);
        rejectPromise(new Error(`T3 WebSocket connection failed for ${tag}.`));
      });
    });
  }

  /**
   * Direct-exec stdin CLI fallback (`shell: false`, zero `cmd.exe` expansion, sanitized errors).
   */
  private async launchViaStdinCli(input: LaunchThreadInput): Promise<LaunchThreadResult> {
    const cliArgs = ["thread", "start", input.projectRoot, "-", "--title", input.title, "--json"];
    const launcher = resolveT3CliLauncher();
    if (!launcher) {
      throw new Error(
        "Could not locate T3 Code executable. Pair with T3 Code (`t3-board pair`) instead.",
      );
    }

    const command = launcher.command;
    const fullArgs = [...launcher.prefixArgs, ...cliArgs];
    const env = launcher.env;

    const stdout = await new Promise<string>((resolveOut, rejectOut) => {
      const child = spawn(command, fullArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        env,
      });

      let out = "";
      child.stdout.on("data", (d) => { out += String(d); });
      child.stderr.resume(); // Drain stderr without forwarding potentially sensitive subprocess text
      child.on("error", () => rejectOut(new Error("Failed to start T3 CLI executable.")));
      child.on("close", (code) => {
        if (code !== 0) {
          rejectOut(new Error(`T3 CLI exited with status code ${code ?? "unknown"}.`));
        } else {
          resolveOut(out);
        }
      });
      child.stdin.write(input.prompt, "utf8");
      child.stdin.end();
    });

    const parsed = JSON.parse(stdout) as { readonly threadId?: string; readonly id?: string; readonly url?: string };
    const threadId = parsed.threadId ?? parsed.id;
    if (!threadId) throw new Error("T3 CLI did not return a threadId.");
    return {
      threadId,
      url: parsed.url ?? null,
      verifiedWorktreePath: null,
    };
  }
}

/** Deterministic in-memory bridge for demo mode and automated tests. */
export class MockT3Bridge implements T3Bridge {
  readonly mode = "mock" as const;
  readonly serverUrl = "http://127.0.0.1:3773";
  readonly launchedThreads: (LaunchThreadInput & { readonly threadId: string })[] = [];
  readonly sentMessages: { readonly threadId: string; readonly message: string }[] = [];
  readonly stoppedThreadIds: string[] = [];
  readonly forceStoppedThreadIds: string[] = [];
  failNextLaunchWith: string | null = null;
  failNextLaunchWithError: Error | null = null;
  failNextStopWith: string | null = null;
  omitVerifiedWorktree = false;
  launchDelayMs = 0;
  readonly threadStatuses = new Map<string, RemoteThreadStatus>();
  mockProjects: T3CodeProject[] = [];
  readonly mutatedScripts: { readonly projectId: string; readonly scripts: readonly T3ProjectScript[] }[] = [];

  async sendThreadMessage(input: { readonly threadId: string; readonly message: string }): Promise<void> {
    this.sentMessages.push(input);
    this.threadStatuses.set(input.threadId, "running");
  }

  async listProjects(): Promise<readonly T3CodeProject[]> {
    return this.mockProjects;
  }

  async upsertProjectScript(
    projectId: string,
    script: T3ProjectScript,
    existingScripts: readonly T3ProjectScript[],
  ): Promise<void> {
    const next = [...existingScripts.filter((s) => s.id !== script.id && s.name !== script.name), script];
    this.mutatedScripts.push({ projectId, scripts: next });
    this.mockProjects = this.mockProjects.map((p) => (p.id === projectId ? { ...p, scripts: next } : p));
  }

  async removeProjectScript(
    projectId: string,
    scriptId: string,
    existingScripts: readonly T3ProjectScript[],
  ): Promise<void> {
    const next = existingScripts.filter((s) => s.id !== scriptId);
    this.mutatedScripts.push({ projectId, scripts: next });
    this.mockProjects = this.mockProjects.map((p) => (p.id === projectId ? { ...p, scripts: next } : p));
  }

  async launchThread(input: LaunchThreadInput): Promise<LaunchThreadResult> {
    if (this.launchDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.launchDelayMs));
    }
    if (this.failNextLaunchWithError) {
      const err = this.failNextLaunchWithError;
      this.failNextLaunchWithError = null;
      throw err;
    }
    if (this.failNextLaunchWith) {
      const msg = this.failNextLaunchWith;
      this.failNextLaunchWith = null;
      throw new Error(msg);
    }
    const threadId = `thr_${randomUUID().slice(0, 8)}`;
    this.launchedThreads.push({ ...input, threadId });
    this.threadStatuses.set(threadId, "running");
    return {
      threadId,
      url: `${this.serverUrl}/threads/${threadId}`,
      verifiedWorktreePath: this.omitVerifiedWorktree ? null : input.worktreePath,
    };
  }

  async stopThread(
    threadId: string,
    options?: { readonly force?: boolean },
  ): Promise<{ readonly stopped: boolean; readonly outcome?: string; readonly detail?: string }> {
    if (this.failNextStopWith) {
      const detail = this.failNextStopWith;
      this.failNextStopWith = null;
      return { stopped: false, outcome: "releasing", detail };
    }
    this.stoppedThreadIds.push(threadId);
    if (options?.force) this.forceStoppedThreadIds.push(threadId);
    this.threadStatuses.set(threadId, "idle");
    return { stopped: true, outcome: options?.force ? "killed" : "graceful_stop" };
  }

  async getThreadStatus(threadId: string): Promise<RemoteThreadStatus> {
    return this.threadStatuses.get(threadId) ?? "running";
  }
}
