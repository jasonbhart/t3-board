/**
 * Argument building for the detached `serve --daemon` hub process.
 *
 * With no project and no tracker requested (e.g. `install`, `start`, `restart`), the daemon starts
 * in `--hub-only` mode: it registers no primary/demo project and hydrates persisted + T3 Code
 * discovered repositories instead. The demo board only appears when `--tracker memory` is explicit.
 */
export function buildHubDaemonArgs(input: {
  readonly cliEntryPath: string;
  readonly host: string;
  readonly port: number;
  readonly projectDir?: string | undefined;
  readonly tracker?: "auto" | "github" | "memory" | undefined;
  readonly repo?: string | undefined;
  readonly syncInterval?: string | undefined;
}): string[] {
  const hubOnly = !input.projectDir && !input.tracker && !input.repo;
  return [
    input.cliEntryPath,
    "serve",
    "--daemon",
    "--host",
    input.host,
    "--port",
    String(input.port),
    ...(hubOnly ? ["--hub-only"] : ["--tracker", input.tracker ?? "auto"]),
    ...(input.projectDir ? ["--project-dir", input.projectDir] : []),
    ...(input.repo ? ["--repo", input.repo] : []),
    ...(input.syncInterval ? ["--sync-interval", input.syncInterval] : []),
  ];
}
