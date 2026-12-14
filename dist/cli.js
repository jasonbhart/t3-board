#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { autostartPlan, installAutostart, isAutostartInstalled, removeAutostart, runAutostartCommand, } from "./autostart.js";
import { buildHubDaemonArgs } from "./hubDaemon.js";
import { BoardMcpServer } from "./mcp/McpServer.js";
import { BoardHub } from "./runtime/BoardHub.js";
import { sha256Hex } from "./runtime/RuntimeStore.js";
import { BoardServer, ensurePrivateDir, loadOrCreateHubSessionToken, openPrivateLogFile, redactHubToken, } from "./server/BoardServer.js";
import { autoPairWithLocalT3Code, defaultAuthPath, LiveT3Bridge, loadPairingCredential, pairWithT3Code, } from "./t3/T3Bridge.js";
import { installT3BoardIntoProjects, uninstallT3BoardFromProjects } from "./t3/install.js";
import { detectProjectEnvironment } from "./tracker/autoDetect.js";
import { MemoryTrackerAdapter } from "./tracker/MemoryTrackerAdapter.js";
function parseArgs(argv) {
    const cmd = argv[0] ?? "help";
    const flags = new Map();
    const positionals = [];
    for (let i = 1; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith("--")) {
            const key = arg.slice(2);
            const next = argv[i + 1];
            if (next && !next.startsWith("--")) {
                flags.set(key, next);
                i++;
            }
            else {
                flags.set(key, "true");
            }
        }
        else {
            positionals.push(arg);
        }
    }
    return { cmd, flags, positionals };
}
function defaultHubLogPath() {
    return join(homedir(), ".t3-board", "hub.log");
}
async function isHubReachable(host, port, hubToken) {
    try {
        const res = await fetch(`http://${host}:${port}/api/projects`, {
            headers: { "X-T3-Board-Token": hubToken },
            signal: AbortSignal.timeout(800),
        });
        return res.ok;
    }
    catch {
        return false;
    }
}
async function waitForHubState(host, port, hubToken, wantUp, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if ((await isHubReachable(host, port, hubToken)) === wantUp) {
            return true;
        }
        await new Promise((r) => setTimeout(r, 60));
    }
    return (await isHubReachable(host, port, hubToken)) === wantUp;
}
async function stopRunningHub(host, port, hubToken) {
    try {
        const res = await fetch(`http://${host}:${port}/api/hub/shutdown`, {
            method: "POST",
            headers: { "X-T3-Board-Token": hubToken },
            signal: AbortSignal.timeout(1500),
        });
        if (!res.ok)
            return false;
        await waitForHubState(host, port, hubToken, false, 3000);
        return true;
    }
    catch {
        return false;
    }
}
async function spawnDetachedHub(input) {
    const logPath = defaultHubLogPath();
    const logFd = openPrivateLogFile(logPath);
    const args = buildHubDaemonArgs(input);
    try {
        const child = spawn(process.execPath, args, {
            detached: true,
            stdio: ["ignore", logFd, logFd],
            windowsHide: true,
        });
        child.unref();
    }
    finally {
        try {
            closeSync(logFd);
        }
        catch {
            // Ignore close error
        }
    }
    const ready = await waitForHubState(input.host, input.port, input.hubToken, true, 6000);
    return { ready, logPath };
}
/** The login-autostart plan for this machine and port (null where unsupported, e.g. Windows). */
function currentAutostartPlan(host, port) {
    return autostartPlan(process.platform, {
        nodePath: process.execPath,
        cliEntryPath: fileURLToPath(import.meta.url),
        host,
        port,
        logPath: defaultHubLogPath(),
        envPath: process.env["PATH"] ?? "",
        home: homedir(),
    }, process.getuid?.() ?? 0);
}
/**
 * Bring the background hub up: through the login service when one is installed (so there is one
 * owner of the port), otherwise as a detached process. Falls back to detached if the service
 * manager refuses.
 */
async function startBackgroundHub(input) {
    const plan = currentAutostartPlan(input.host, input.port);
    if (plan && isAutostartInstalled(plan)) {
        const err = runAutostartCommand(plan.restart);
        if (!err) {
            const ready = await waitForHubState(input.host, input.port, input.hubToken, true, 10_000);
            return { ready, logPath: defaultHubLogPath(), viaService: true };
        }
        console.error(`${err}. Starting the hub directly instead.`);
    }
    return { ...(await spawnDetachedHub(input)), viaService: false };
}
/** Check if a T3 Board hub is already running on host:port and attach this project to it. */
async function tryAttachToRunningHub(input) {
    const baseUrl = `http://${input.host}:${input.port}`;
    try {
        const probe = await fetch(`${baseUrl}/api/projects`, {
            headers: { "X-T3-Board-Token": input.hubToken },
        });
        if (!probe.ok)
            return null;
        const addRes = await fetch(`${baseUrl}/api/projects`, {
            method: "POST",
            headers: {
                "X-T3-Board-Token": input.hubToken,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                projectDir: input.projectDir,
                tracker: input.tracker,
                ...(input.repo ? { repo: input.repo } : {}),
            }),
        });
        if (!addRes.ok) {
            const errData = (await addRes.json().catch(() => ({})));
            throw new Error(errData.error ?? `Failed to register project on running hub (${addRes.status})`);
        }
        const data = (await addRes.json());
        return data.project ?? null;
    }
    catch (err) {
        // Connection refused -> hub is not running yet; propagate actual API registration errors
        if (err instanceof TypeError || (err instanceof Error && /ECONNREFUSED|fetch failed/i.test(err.message))) {
            return null;
        }
        throw err;
    }
}
async function main() {
    const { cmd, flags, positionals } = parseArgs(process.argv.slice(2));
    if (cmd === "pair") {
        const input = positionals[0];
        const cred = input
            ? await pairWithT3Code(input, flags.get("server"))
            : await autoPairWithLocalT3Code();
        console.log(`Paired with T3 Code at ${cred.serverUrl} (${cred.environmentLabel ?? "unnamed"}, v${cred.serverVersion ?? "?"}).`);
        console.log(`Saved credential to ${defaultAuthPath()}`);
        return;
    }
    if (cmd === "start") {
        const port = Number.parseInt(flags.get("port") ?? "7840", 10);
        const host = flags.get("host") ?? "127.0.0.1";
        const hubToken = loadOrCreateHubSessionToken(port);
        if (await isHubReachable(host, port, hubToken)) {
            console.log(`T3 Board hub is already running on http://${host}:${port}.`);
            return;
        }
        const cliEntryPath = fileURLToPath(import.meta.url);
        const { ready, logPath } = await startBackgroundHub({
            cliEntryPath,
            host,
            port,
            hubToken,
            projectDir: flags.get("project-dir"),
            tracker: flags.get("tracker"),
            repo: flags.get("repo"),
            syncInterval: flags.get("sync-interval"),
        });
        if (!ready) {
            console.error(`T3 Board hub did not come up on http://${host}:${port} in time. Check ${logPath}`);
            process.exit(1);
        }
        console.log(`Started T3 Board hub in background on http://${host}:${port} (log: ${logPath}).`);
        return;
    }
    if (cmd === "restart") {
        const port = Number.parseInt(flags.get("port") ?? "7840", 10);
        const host = flags.get("host") ?? "127.0.0.1";
        const hubToken = loadOrCreateHubSessionToken(port);
        // Stops a detached hub too, so the login service (if any) can take the port.
        await stopRunningHub(host, port, hubToken);
        const cliEntryPath = fileURLToPath(import.meta.url);
        const { ready, logPath } = await startBackgroundHub({
            cliEntryPath,
            host,
            port,
            hubToken,
            projectDir: flags.get("project-dir"),
            tracker: flags.get("tracker"),
            repo: flags.get("repo"),
            syncInterval: flags.get("sync-interval"),
        });
        if (!ready) {
            console.error(`T3 Board hub failed to restart on http://${host}:${port}. Check ${logPath}`);
            process.exit(1);
        }
        console.log(`Restarted T3 Board hub in background on http://${host}:${port} (log: ${logPath}).`);
        return;
    }
    if (cmd === "stop") {
        const port = Number.parseInt(flags.get("port") ?? "7840", 10);
        const host = flags.get("host") ?? "127.0.0.1";
        const hubToken = loadOrCreateHubSessionToken(port);
        const stopped = await stopRunningHub(host, port, hubToken);
        console.log(stopped
            ? `Stopped T3 Board hub on http://${host}:${port}.`
            : `No T3 Board hub running on http://${host}:${port}.`);
        return;
    }
    if (cmd === "status") {
        const envInfo = detectProjectEnvironment(flags.get("project-dir"));
        const cred = loadPairingCredential();
        const port = Number.parseInt(flags.get("port") ?? "7840", 10);
        const hubToken = loadOrCreateHubSessionToken(port);
        let runningProjects = null;
        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/projects`, {
                headers: { "X-T3-Board-Token": hubToken },
            });
            if (res.ok) {
                const data = (await res.json());
                runningProjects = data.projects ?? [];
            }
        }
        catch {
            runningProjects = null;
        }
        console.log("Project dir     :", envInfo.projectDir);
        console.log("T3 Code pairing :", cred ? `${cred.serverUrl} (paired ${cred.pairedAt})` : "not paired");
        console.log("Detected remote :", envInfo.remote ? `${envInfo.remote.forge} (${envInfo.remote.owner}/${envInfo.remote.repo})` : "none");
        console.log(`Hub (:${port})     :`, runningProjects ? `running (${runningProjects.map((p) => p.id).join(", ") || "0 projects"})` : "stopped");
        const plan = currentAutostartPlan("127.0.0.1", port);
        console.log("Start at login  :", !plan
            ? "not supported on this platform"
            : isAutostartInstalled(plan)
                ? `on (${plan.kind}: ${plan.filePath})`
                : "off (run `t3-board install` to turn it on)");
        return;
    }
    if (cmd === "install") {
        const port = Number.parseInt(flags.get("port") ?? "7840", 10);
        const bridge = new LiveT3Bridge();
        const cred = await bridge.ensureValidCredential();
        if (!cred) {
            console.error(`Could not auto-pair with T3 Code${bridge.lastAuthError ? ` (${bridge.lastAuthError})` : ""}. Make sure T3 Code is running on this host, or run \`t3-board pair <url>\`.`);
            process.exit(1);
        }
        const cliEntryPath = fileURLToPath(import.meta.url);
        const hubToken = loadOrCreateHubSessionToken(port);
        const res = await installT3BoardIntoProjects(bridge, {
            cliEntryPath,
            port,
            hubToken,
            includeNonGitHub: flags.get("all") !== "false",
        });
        console.log(`Installed T3 Board script into ${res.updated.length} T3 Code project(s):`);
        for (const p of res.updated) {
            console.log(`  ✔ ${p.title} -> ${p.scope}`);
        }
        if (res.skipped.length > 0) {
            console.log(`Skipped ${res.skipped.length} project(s): ${res.skipped.map((s) => `${s.title} (${s.reason})`).join(", ")}`);
        }
        // T3 Code opens the ▶ T3 Board preview the instant the script starts and never retries, so the
        // hub has to be listening before the click: start it at login.
        const plan = currentAutostartPlan("127.0.0.1", port);
        const wantAutostart = flags.get("autostart") !== "false";
        let serviceReady = false;
        if (plan && wantAutostart) {
            const err = installAutostart(plan);
            if (err) {
                console.error(`Could not set up start at login (${err}). The hub will start when you click ▶ T3 Board instead.`);
            }
            else {
                // Hand the port to the service: stop a hub started the old way first.
                await stopRunningHub("127.0.0.1", port, hubToken);
                const started = await startBackgroundHub({ cliEntryPath, host: "127.0.0.1", port, hubToken });
                serviceReady = started.ready && started.viaService;
                console.log(started.ready
                    ? `Hub starts at login (${plan.kind}: ${plan.filePath}) and is running on http://127.0.0.1:${port}.`
                    : `Hub start at login is set up (${plan.filePath}), but it did not come up yet. Check ${started.logPath}`);
            }
        }
        else if (plan && !wantAutostart && isAutostartInstalled(plan)) {
            removeAutostart(plan);
            console.log(`Turned off start at login (removed ${plan.filePath}).`);
        }
        else if (!plan) {
            console.log("Start at login isn't supported on this platform yet: if the ▶ T3 Board preview opens before the hub is ready, refresh it once.");
        }
        if (!serviceReady) {
            if (!(await isHubReachable("127.0.0.1", port, hubToken))) {
                const { ready, logPath } = await spawnDetachedHub({ cliEntryPath, host: "127.0.0.1", port, hubToken });
                if (ready) {
                    console.log(`Started T3 Board hub daemon on http://127.0.0.1:${port} (log: ${logPath}).`);
                }
            }
            else {
                console.log(`T3 Board hub daemon is already running on http://127.0.0.1:${port}.`);
            }
        }
        return;
    }
    if (cmd === "uninstall") {
        const bridge = new LiveT3Bridge();
        const cred = await bridge.ensureValidCredential();
        if (!cred) {
            console.error("Could not connect to T3 Code. Make sure T3 Code Desktop is running.");
            process.exit(1);
        }
        const removed = await uninstallT3BoardFromProjects(bridge);
        const plan = currentAutostartPlan("127.0.0.1", Number.parseInt(flags.get("port") ?? "7840", 10));
        if (plan && isAutostartInstalled(plan)) {
            removeAutostart(plan);
            console.log(`Removed start at login (${plan.filePath}); the hub has been stopped.`);
        }
        console.log(removed.length > 0
            ? `Removed T3 Board script from ${removed.length} project(s): ${removed.join(", ")}`
            : "No T3 Board scripts were installed in T3 Code projects.");
        return;
    }
    if (cmd === "init") {
        const port = Number.parseInt(flags.get("port") ?? "7840", 10);
        const envInfo = detectProjectEnvironment(flags.get("project-dir"));
        const scope = envInfo.remote?.forge === "github"
            ? `${envInfo.remote.owner}/${envInfo.remote.repo}`
            : "demo/t3-board";
        const hubToken = loadOrCreateHubSessionToken(port);
        const t3JsonPath = join(process.cwd(), "t3.json");
        const existing = existsSync(t3JsonPath)
            ? JSON.parse(readFileSync(t3JsonPath, "utf8"))
            : {};
        const scripts = Array.isArray(existing.scripts) ? [...existing.scripts] : [];
        if (!scripts.some((s) => s["name"] === "T3 Board")) {
            scripts.push({
                name: "T3 Board",
                command: `npx t3-board open --tracker auto --port ${port}`,
                icon: "play",
                previewUrl: `http://127.0.0.1:${port}/?project=${encodeURIComponent(scope)}`,
                autoOpenPreview: true,
            });
        }
        writeFileSync(t3JsonPath, JSON.stringify({ ...existing, scripts }, null, 2) + "\n", "utf8");
        console.log(`Updated ${t3JsonPath} (secret-free for git).`);
        console.log("\nFor seamless zero-click unlock in T3 Code's local project script settings, set Preview URL to:");
        console.log(`  http://127.0.0.1:${port}/auth?token=${encodeURIComponent(hubToken)}&project=${encodeURIComponent(scope)}`);
        console.log("\nRegister the single global MCP server once in T3 Code (Settings -> Tools):");
        console.log(JSON.stringify({ "t3-board": { url: `http://127.0.0.1:${port}/mcp` } }, null, 2));
        return;
    }
    if (cmd === "serve" || cmd === "open") {
        const port = Number.parseInt(flags.get("port") ?? "7840", 10);
        const host = flags.get("host") ?? "127.0.0.1";
        const envInfo = detectProjectEnvironment(flags.get("project-dir"));
        const requestedTrackerRaw = flags.get("tracker") ?? envInfo.repoConfig?.tracker ?? "auto";
        const requestedTracker = requestedTrackerRaw === "github" || requestedTrackerRaw === "memory" ? requestedTrackerRaw : "auto";
        const explicitRepoStr = flags.get("repo") ?? envInfo.repoConfig?.repo;
        const hubToken = loadOrCreateHubSessionToken(port);
        const isDaemonChild = flags.get("daemon") === "true";
        // If a T3 Board hub is already running on host:port, seamlessly attach this project to it!
        const attached = isDaemonChild
            ? null
            : await tryAttachToRunningHub({
                host,
                port,
                hubToken,
                projectDir: envInfo.projectDir,
                tracker: requestedTracker,
                repo: explicitRepoStr,
            });
        if (attached) {
            const authUrl = `http://${host}:${port}/auth?token=${encodeURIComponent(hubToken)}&project=${encodeURIComponent(attached.id)}`;
            console.log(`Attached "${attached.name}" to running T3 Board hub on http://${host}:${port}`);
            console.log(`  Open UI : ${authUrl}`);
            console.log(`  MCP     : http://${host}:${port}/mcp (shared across all projects)`);
            if (cmd === "open" || flags.get("detach") === "true") {
                return;
            }
            // Keep the script terminal alive while attached so T3 Code's script runner stays green
            const keepAlive = setInterval(() => { }, 60_000);
            const stopKeepAlive = () => {
                clearInterval(keepAlive);
                process.exit(0);
            };
            process.on("SIGINT", stopKeepAlive);
            process.on("SIGTERM", stopKeepAlive);
            return;
        }
        // `t3-board open` spawns the hub as a detached background daemon so closing the T3 Code
        // terminal tab never kills the hub or interrupts active agent MCP status reports.
        if (cmd === "open") {
            const cliEntryPath = fileURLToPath(import.meta.url);
            const { ready, logPath, viaService } = await startBackgroundHub({
                cliEntryPath,
                host,
                port,
                hubToken,
                projectDir: envInfo.projectDir,
                tracker: requestedTracker,
                repo: explicitRepoStr,
                syncInterval: flags.get("sync-interval"),
            });
            if (!ready) {
                console.error(`T3 Board hub failed to start on http://${host}:${port}. Check ${logPath}`);
                process.exit(1);
            }
            // The login service runs a hub with no primary project: attach this one now.
            const serviceAttached = viaService
                ? await tryAttachToRunningHub({
                    host,
                    port,
                    hubToken,
                    projectDir: envInfo.projectDir,
                    tracker: requestedTracker,
                    repo: explicitRepoStr,
                })
                : null;
            if (viaService && !serviceAttached) {
                console.error(`T3 Board hub started on http://${host}:${port} but this project could not be attached. Check ${logPath}`);
                process.exit(1);
            }
            const scope = serviceAttached?.id ??
                explicitRepoStr ??
                (envInfo.remote?.forge === "github"
                    ? `${envInfo.remote.owner}/${envInfo.remote.repo}`
                    : "demo/t3-board");
            const authUrl = `http://${host}:${port}/auth?token=${encodeURIComponent(hubToken)}&project=${encodeURIComponent(scope)}`;
            console.log(`Started T3 Board hub daemon on http://${host}:${port} (log: ${logPath})`);
            console.log(`  Open UI : ${authUrl}`);
            console.log(`  MCP     : http://${host}:${port}/mcp (shared across all projects)`);
            console.log(viaService
                ? "  Tip     : The hub starts at login, so next time the preview opens instantly."
                : "  Tip     : If the preview tab opened before startup finished, hit Refresh once — the hub stays running in the background. `t3-board install` sets it to start at login.");
            return;
        }
        // Start the shared Multi-Project T3 Board Hub — register primary project & bind HTTP port IMMEDIATELY
        // so T3 Code's autoOpenPreview never races slow background discovery or gh auth lookups!
        const registryPath = flags.get("no-registry") === "true"
            ? null
            : join(homedir(), ".t3-board", "projects.json");
        // Holds the project registry, per-repo databases and session tokens: owner-only.
        ensurePrivateDir(join(homedir(), ".t3-board"));
        const hub = new BoardHub({ registryPath });
        // `--hub-only` (install/start/restart daemons): no primary project, and never a demo board.
        // Persisted and T3 Code-discovered repositories are hydrated below once the port is bound.
        const hubOnly = flags.get("hub-only") === "true";
        const primary = hubOnly
            ? null
            : hub.addProject({
                projectDir: envInfo.projectDir,
                tracker: requestedTracker,
                repo: explicitRepoStr,
                seedDemo: true,
            });
        if (primary)
            hub.setDefaultProject(primary.info.id);
        // Seed one proposed plan in offline demo mode so Approve & Build is immediately testable
        if (primary && primary.info.kind === "memory" && primary.tracker instanceof MemoryTrackerAdapter) {
            const issues = await primary.tracker.listIssues();
            const planCard = issues.find((i) => i.number === 4);
            if (planCard && primary.runtime.getExecution(planCard.id).planRevision === 0) {
                const planMd = "### Implementation Plan\n1. Bind `j` / `k` to cycle visible cards\n2. Bind `Enter` to open the detail pane and `Esc` to close\n3. Ignore keys when `Ctrl`/`Cmd`/`Alt` or an input is active";
                const summary = "Proposed keyboard triage shortcuts ready for your approval.";
                const claimed = primary.runtime.claimStep({
                    scope: primary.tracker.scope,
                    cardId: planCard.id,
                    cardLabel: planCard.key,
                    mode: "plan",
                });
                primary.runtime.recordStepReport({
                    cardId: planCard.id,
                    stepId: claimed.stepId,
                    rawToken: claimed.stepToken,
                    idempotencyKey: "seed-plan",
                    payloadHash: sha256Hex(JSON.stringify({ status: "plan_ready", summary, planMarkdown: planMd, prUrl: null })),
                    responseJson: JSON.stringify({
                        applied: true,
                        replayed: false,
                        cardId: planCard.id,
                        key: planCard.key,
                        status: "plan_ready",
                        summary,
                    }),
                    nextStatus: "plan_ready",
                    summary,
                    planMarkdown: planMd,
                });
            }
        }
        const mcp = new BoardMcpServer(hub);
        let server;
        const shutdown = async () => {
            hub.stopSmartSync();
            await server.close();
            hub.close();
            process.exit(0);
        };
        server = new BoardServer({ hub, mcp, uiSessionToken: hubToken, onShutdown: () => void shutdown() });
        const syncIntervalSec = Math.max(15, Number.parseInt(flags.get("sync-interval") ?? "60", 10));
        const bound = await server.listen(port, host);
        hub.startSmartSync(syncIntervalSec * 1000);
        if (primary?.info.kind === "github") {
            void primary.control.syncNow().catch(() => { });
        }
        // Hydrate persisted projects + auto-discover T3 Code projects AFTER the port is already accepting connections
        void (async () => {
            hub.loadPersistedProjects();
            const startupBridge = new LiveT3Bridge();
            await startupBridge.ensureValidCredential().catch(() => { });
            await hub.discoverT3Projects(startupBridge).catch(() => { });
        })();
        const projectAuthUrl = primary
            ? `${bound.authUrl}&project=${encodeURIComponent(primary.info.id)}`
            : bound.authUrl;
        const hubKind = !primary
            ? "MULTI-PROJECT HUB"
            : primary.info.kind === "memory"
                ? "DEMO + MULTI-PROJECT HUB"
                : "LIVE GITHUB MULTI-PROJECT HUB";
        console.log(`T3 Board Hub running (${hubKind})`);
        // A detached daemon's stdout goes to hub.log: never persist the reusable session token there.
        console.log(`  Open UI : ${isDaemonChild ? `${redactHubToken(projectAuthUrl)} (use ▶ T3 Board in T3 Code, or run \`t3-board open\` in a repo, for a signed-in link)` : projectAuthUrl}`);
        console.log(`  Primary : ${primary ? primary.info.id : "(none — hydrating saved and T3 Code projects)"}`);
        console.log(`  MCP     : ${bound.url}/mcp (shared across all projects)`);
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
        return;
    }
    console.log(`T3 Board — Zero-fork Multi-Project Mission Control for T3 Code

Commands:
  install   [--port 7840] [--autostart true|false]
                           Add the T3 Board script to EVERY existing T3 Code project & start the hub at login
  uninstall                Remove the T3 Board script from all T3 Code projects and the login service
  start     [--port 7840]  Start the detached background T3 Board hub daemon
  restart   [--port 7840]  Restart the background T3 Board hub daemon (use after git pull)
  stop      [--port 7840]  Gracefully stop the running T3 Board hub daemon
  open      [--tracker auto|github|memory] [--repo owner/name] [--project-dir path] [--port 7840]
  serve     [--tracker auto|github|memory] [--repo owner/name] [--project-dir path] [--sync-interval 60] [--port 7840]
  pair      [pairing-url]  Auto-pair with local T3 Code (or pass a remote URL)
  init      [--port 7840]
  status    [--project-dir path] [--port 7840]`);
}
await main();
