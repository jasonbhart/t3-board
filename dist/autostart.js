import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import { buildHubDaemonArgs } from "./hubDaemon.js";
const SYSTEMD_UNIT = "t3-board.service";
const LAUNCHD_LABEL = "dev.t3board.hub";
/** systemd expands `%` specifiers and `$VAR` in ExecStart/Environment: escape both. */
function systemdEscape(value) {
    return value.replace(/%/g, "%%").replace(/\$/g, "$$$$");
}
function systemdQuote(value) {
    return `"${systemdEscape(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
function xmlEscape(value) {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}
export function autostartPlan(platform, spec, uid) {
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
        const ctl = (...args) => ({ argv: ["systemctl", "--user", ...args] });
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
export function isAutostartInstalled(plan) {
    if (!existsSync(plan.filePath))
        return false;
    try {
        return readFileSync(plan.filePath, "utf8").includes(plan.marker);
    }
    catch {
        return false;
    }
}
/** Run one service-manager command; returns an error message, or null on success. */
export function runAutostartCommand(cmd) {
    const [file, ...args] = cmd.argv;
    const res = spawnSync(file, args, { encoding: "utf8", timeout: 15_000 });
    if (res.status === 0 || cmd.tolerateFailure)
        return null;
    const detail = (res.stderr || res.stdout || res.error?.message || "").trim();
    return `\`${cmd.argv.join(" ")}\` failed${detail ? `: ${detail}` : ""}`;
}
/** Write the service file and register it to start at login. Returns an error message, or null. */
export function installAutostart(plan) {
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
export function removeAutostart(plan) {
    const [first, ...rest] = plan.disable;
    if (first)
        runAutostartCommand(first);
    rmSync(plan.filePath, { force: true });
    for (const cmd of rest)
        runAutostartCommand(cmd);
}
