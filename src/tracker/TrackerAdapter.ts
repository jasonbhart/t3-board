import type { PrFixContext, SyncHealth, TrackerIssue, TrackerKind } from "../domain/types.ts";

export interface CreateIssueInput {
  readonly title: string;
  readonly body: string;
}

export interface SyncOutcome {
  readonly changed: boolean;
  readonly issues: readonly TrackerIssue[];
  readonly health: SyncHealth;
}

export interface TrackerAdapter {
  readonly kind: TrackerKind;
  readonly scope: string;

  /** Batched refresh from upstream tracker (persisted atomically in SQLite; preserves active cards). */
  sync(options?: { readonly force?: boolean }): Promise<SyncOutcome>;

  /** Fast local read from the latest persisted/cached snapshot. */
  listIssues(): Promise<readonly TrackerIssue[]>;
  getIssue(cardIdOrKey: string): Promise<TrackerIssue | null>;

  /** Explicitly verify dependencies before dispatching an agent (fail-closed on API error). */
  verifyDependencies(cardId: string): Promise<TrackerIssue | null>;

  /** Fetch live failing CI checks & review comments for a specific PR before dispatching `fix`. */
  fetchPrFixContext(prNumber: number, prRepository?: string): Promise<PrFixContext | null>;

  /** Create a plain, idiomatic issue in the tracker (zero proprietary labels). */
  createIssue(input: CreateIssueInput): Promise<TrackerIssue>;

  /** Close or reopen an issue (native tracker state, used by Done drag-and-drop). */
  setIssueState(cardId: string, state: "open" | "closed"): Promise<TrackerIssue>;

  /** Mark a linked draft PR as ready for review (native GitHub PR action). */
  markPullRequestReady?(cardId: string, prId: string): Promise<TrackerIssue>;

  getSyncHealth(): SyncHealth;
}
