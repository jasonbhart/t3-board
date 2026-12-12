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
    const command = ghScope
      ? `node "${options.cliEntryPath}" serve --tracker auto --project-dir "${proj.workspaceRoot}" --port ${options.port}`
      : `node "${options.cliEntryPath}" serve --tracker memory --port ${options.port}`;

    const script: T3ProjectScript = {
      id: "t3-board",
      name: "T3 Board",
      command,
      icon: "play",
      runOnWorktreeCreate: false,
      previewUrl: `http://127.0.0.1:${options.port}/auth?token=${encodeURIComponent(options.hubToken)}&project=${encodeURIComponent(scope)}`,
      autoOpenPreview: true,
    };

    await bridge.upsertProjectScript(proj.id, script, proj.scripts);
    updated.push({ projectId: proj.id, title: proj.title, scope });
  }

  return { updated, skipped };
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
