import { existsSync } from "node:fs";
import { detectProjectEnvironment } from "../tracker/autoDetect.ts";
import type { T3Bridge, T3ProjectScript } from "./T3Bridge.ts";

export interface InstallIntoT3Result {
  readonly updated: readonly { readonly projectId: string; readonly title: string; readonly scope: string }[];
  readonly skipped: readonly { readonly projectId: string; readonly title: string; readonly reason: string }[];
}

/**
 * Install the `T3 Board` project script (with seamless shared-hub auto-unlock `previewUrl`)
 * into EVERY active project registered in the paired T3 Code instance.
 */
export async function installT3BoardIntoProjects(
  bridge: T3Bridge,
  options: {
    readonly cliEntryPath: string;
    readonly port: number;
    readonly hubToken: string;
    readonly includeNonGitHub?: boolean;
    readonly platform?: NodeJS.Platform;
  },
): Promise<InstallIntoT3Result> {
  if (!bridge.listProjects || !bridge.upsertProjectScript) {
    throw new Error("T3 bridge does not support listing or mutating projects.");
  }
  const projects = await bridge.listProjects();
  const updated: { readonly projectId: string; readonly title: string; readonly scope: string }[] = [];
  const skipped: { readonly projectId: string; readonly title: string; readonly reason: string }[] = [];

  for (const proj of projects) {
    if (proj.archived) {
      skipped.push({ projectId: proj.id, title: proj.title, reason: "archived" });
      continue;
    }

    const exists = existsSync(proj.workspaceRoot);
    const envInfo = exists ? detectProjectEnvironment(proj.workspaceRoot) : null;
    const ghScope =
      envInfo?.repoConfig?.repo ??
      (envInfo?.remote?.forge === "github"
        ? `${envInfo.remote.owner}/${envInfo.remote.repo}`
        : null);

    if (!ghScope && !options.includeNonGitHub) {
      skipped.push({ projectId: proj.id, title: proj.title, reason: "no GitHub remote" });
      continue;
    }

    const scope = ghScope ?? "demo/t3-board";
    const openCommand = ghScope
      ? `node "${options.cliEntryPath}" open --tracker auto --project-dir "${proj.workspaceRoot}" --port ${options.port}`
      : `node "${options.cliEntryPath}" open --tracker memory --port ${options.port}`;
    const exitSuffix = closeTerminalOnSuccess(options.platform ?? process.platform);
    const command = openCommand + exitSuffix;

    const script: T3ProjectScript = {
      id: "t3-board",
      name: "T3 Board",
      command,
      icon: "play",
      runOnWorktreeCreate: false,
      // Makes T3 Code start a fresh terminal instead of typing into one of the user's idle
      // shells, which `&& exit` would otherwise close. Only paired with the exit: without it,
      // every click would leave another terminal behind.
      ...(exitSuffix ? { stopOnSettle: true } : {}),
      previewUrl: `http://127.0.0.1:${options.port}/auth?token=${encodeURIComponent(options.hubToken)}&project=${encodeURIComponent(scope)}`,
      autoOpenPreview: true,
    };

    await bridge.upsertProjectScript(proj.id, script, proj.scripts);
    updated.push({ projectId: proj.id, title: proj.title, scope });
  }

  return { updated, skipped };
}

/**
 * T3 Code forces its terminal drawer open whenever a project script runs, and the script
 * config has no switch to stop that. `open` returns within a second or two (it attaches to the
 * hub, or starts it detached), so on success we exit the shell: T3 Code then closes that
 * terminal, and the drawer too when it was the only one. On failure the shell stays up so the
 * error remains readable. Windows is left alone: Windows PowerShell 5.1 can't parse `&&`.
 * The script also sets `stopOnSettle`, so T3 Code runs it in a fresh terminal of its own.
 */
export function closeTerminalOnSuccess(platform: NodeJS.Platform): string {
  return platform === "win32" ? "" : " && exit";
}

/** Remove the `t3-board` script from every T3 Code project (leaving all other scripts intact). */
export async function uninstallT3BoardFromProjects(bridge: T3Bridge): Promise<readonly string[]> {
  if (!bridge.listProjects || !bridge.removeProjectScript) {
    throw new Error("T3 bridge does not support listing or mutating projects.");
  }
  const projects = await bridge.listProjects();
  const removedFrom: string[] = [];
  for (const proj of projects) {
    if (!proj.scripts.some((s) => s.id === "t3-board")) continue;
    await bridge.removeProjectScript(proj.id, "t3-board", proj.scripts);
    removedFrom.push(proj.title);
  }
  return removedFrom;
}
