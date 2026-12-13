import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import { buildHubDaemonArgs } from "./hubDaemon.ts";

/**
 * Start the hub at login, so port 7840 is already listening when T3 Code opens the ▶ T3 Board
 * preview. T3 Code opens that preview the moment the script starts and never retries, so a hub
 * started on click always loses that race on a cold start.
 */
export interface AutostartSpec {
  readonly nodePath: string;
  readonly cliEntryPath: string;
  readonly host: string;
  readonly port: number;
  readonly logPath: string;
  /** PATH at install time: login services get a minimal PATH that may not include gh or git. */
  readonly envPath: string;
  readonly home: string;
}

export interface AutostartCommand {
  readonly argv: readonly string[];
  /** e.g. unloading a LaunchAgent that is not loaded yet. */
  readonly tolerateFailure?: boolean;
}

export interface AutostartPlan {
  readonly kind: "systemd" | "launchd";
  readonly filePath: string;
  readonly content: string;
  /** Run after writing the file: register it to start at login (macOS also starts it now). */
  readonly enable: readonly AutostartCommand[];
  /**
   * (Re)start the service now. Used for every start: it works whether the service is running,
   * stopped, failed, or still exiting (a plain start can no-op on a unit that is shutting down).
   */
  readonly restart: AutostartCommand;
  /** Run before deleting the file: stop the service and unregister it. */
  readonly disable: readonly AutostartCommand[];
  /** Identifies a file written for this port. */
  readonly marker: string;
}

const SYSTEMD_UNIT = "t3-board.service";
const LAUNCHD_LABEL = "dev.t3board.hub";

/** systemd expands `%` specifiers and `$VAR` in ExecStart/Environment: escape both. */
function systemdEscape(value: string): string {
  return value.replace(/%/g, "%%").replace(/\$/g, "$$$$");
}

function systemdQuote(value: string): string {
  return `"${systemdEscape(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function autostartPlan(platform: NodeJS.Platform, spec: AutostartSpec, uid: number): AutostartPlan | null {
  const argv = [spec.nodePath, ...buildHubDaemonArgs({ cliEntryPath: spec.cliEntryPath, host: spec.host, port: spec.port })];
  const marker = `t3-board hub on port ${spec.port}`;

  if (platform === "linux") {
    const content = [
      `# ${marker} (written by \`t3-board install\`; removed by \`t3-board uninstall\`)`,
      "[Unit]",
      `Description=T3 Board hub (port ${spec.port})`,
      "",
      "[Service]",
      `ExecStart=${argv.map(systemdQuote).join(" ")}`,
      `Environment=${systemdQuote(`PATH=${spec.envPath}`)}`,
      "Restart=on-failure",
      "RestartSec=5",
      `StandardOutput=append:${systemdEscape(spec.logPath)}`,
      `StandardError=append:${systemdEscape(spec.logPath)}`,
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n");
    const ctl = (...args: string[]): AutostartCommand => ({ argv: ["systemctl", "--user", ...args] });
    return {
      kind: "systemd",
      filePath: posix.join(spec.home, ".config", "systemd", "user", SYSTEMD_UNIT),
      content,
      enable: [ctl("daemon-reload"), ctl("enable", SYSTEMD_UNIT)],
      restart: ctl("restart", SYSTEMD_UNIT),
      disable: [{ ...ctl("disable", "--now", SYSTEMD_UNIT), tolerateFailure: true }, { ...ctl("daemon-reload"), tolerateFailure: true }],
      marker,
    };
  }

  if (platform === "darwin") {
    const filePath = posix.join(spec.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    const target = `gui/${uid}/${LAUNCHD_LABEL}`;
    const content = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
      `<!-- ${marker} (written by t3-board install; removed by t3-board uninstall) -->`,
      `<plist version="1.0">`,
      `<dict>`,
      `  <key>Label</key>`,
      `  <string>${LAUNCHD_LABEL}</string>`,
      `  <key>ProgramArguments</key>`,
      `  <array>`,
      ...argv.map((a) => `    <string>${xmlEscape(a)}</string>`),
      `  </array>`,
      `  <key>EnvironmentVariables</key>`,
      `  <dict>`,
      `    <key>PATH</key>`,
      `    <string>${xmlEscape(spec.envPath)}</string>`,
      `  </dict>`,
      `  <key>RunAtLoad</key>`,
      `  <true/>`,
      `  <key>KeepAlive</key>`,
      `  <dict>`,
      `    <key>SuccessfulExit</key>`,
      `    <false/>`,
      `  </dict>`,
      `  <key>StandardOutPath</key>`,
      `  <string>${xmlEscape(spec.logPath)}</string>`,
      `  <key>StandardErrorPath</key>`,
      `  <string>${xmlEscape(spec.logPath)}</string>`,
      `</dict>`,
      `</plist>`,
      ``,
    ].join("\n");
    return {
      kind: "launchd",
      filePath,
      content,
      enable: [
        { argv: ["launchctl", "bootout", target], tolerateFailure: true },
        { argv: ["launchctl", "bootstrap", `gui/${uid}`, filePath] },
      ],
      restart: { argv: ["launchctl", "kickstart", "-k", target] },
      disable: [{ argv: ["launchctl", "bootout", target], tolerateFailure: true }],
      marker,
    };
  }

  return null;
}

export function isAutostartInstalled(plan: AutostartPlan): boolean {
  if (!existsSync(plan.filePath)) return false;
  try {
    return readFileSync(plan.filePath, "utf8").includes(plan.marker);
  } catch {
    return false;
  }
}

/** Run one service-manager command; returns an error message, or null on success. */
export function runAutostartCommand(cmd: AutostartCommand): string | null {
  const [file, ...args] = cmd.argv;
  const res = spawnSync(file!, args, { encoding: "utf8", timeout: 15_000 });
  if (res.status === 0 || cmd.tolerateFailure) return null;
  const detail = (res.stderr || res.stdout || res.error?.message || "").trim();
  return `\`${cmd.argv.join(" ")}\` failed${detail ? `: ${detail}` : ""}`;
}

/** Write the service file and register it to start at login. Returns an error message, or null. */
export function installAutostart(plan: AutostartPlan): string | null {
  mkdirSync(dirname(plan.filePath), { recursive: true });
  writeFileSync(plan.filePath, plan.content, "utf8");
  for (const cmd of plan.enable) {
    const err = runAutostartCommand(cmd);
    if (err) {
      rmSync(plan.filePath, { force: true });
      return err;
    }
  }
  return null;
}

/** Stop and unregister the service, then delete its file. */
export function removeAutostart(plan: AutostartPlan): void {
  const [first, ...rest] = plan.disable;
  if (first) runAutostartCommand(first);
  rmSync(plan.filePath, { force: true });
  for (const cmd of rest) runAutostartCommand(cmd);
}
