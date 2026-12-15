import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, posix } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isCustomLaneAnchor, isCustomLaneDropAction, isTransitionKey } from "../domain/stages.js";
const MAX_CUSTOM_LANES = 6;
function isStageKind(value) {
    return value === "design" || value === "plan";
}
function mapArtifactRow(r) {
    return {
        id: r.id,
        scope: r.scope,
        cardId: r.card_id,
        laneId: r.lane_id,
        stageKind: r.stage_kind,
        revision: Number(r.revision),
        markdown: r.markdown,
        source: r.source,
        feedback: r.feedback,
        threadId: r.thread_id,
        threadUrl: r.thread_url,
        upstreamArtifactId: r.upstream_artifact_id,
        viewedAt: r.viewed_at,
        approvedAt: r.approved_at,
        createdAt: r.created_at,
    };
}
function mapCustomLaneRow(r) {
    return {
        id: r.lane_id,
        label: r.label,
        anchor: isCustomLaneAnchor(r.anchor) ? r.anchor : "after_queue",
        position: Number(r.position ?? 0),
        onDrop: isCustomLaneDropAction(r.on_drop) ? r.on_drop : "park",
        instruction: r.instruction ?? "",
        stageKind: isStageKind(r.stage_kind) ? r.stage_kind : null,
        artifactPath: r.artifact_path ? String(r.artifact_path) : null,
    };
}
export function sha256Hex(value) {
    return createHash("sha256").update(value, "utf8").digest("hex");
}
function constantTimeHexEqual(a, b) {
    const bufA = Buffer.from(a, "hex");
    const bufB = Buffer.from(b, "hex");
    return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
/**
 * Local-first SQLite store (`node:sqlite`) with strict state-machine & repository isolation:
 * - Scopes execution claims, crash recovery, active card pinning, and local queue priorities per repository (`scope`).
 * - Claims steps BEFORE worktree provisioning and clears stale `active_thread_id` on new claim.
 * - Step-conditional `setStepWorktree`, `attachLaunchedThread`, `finishStop`, and `reconcileThreadStatus`.
 * - Enforces plan-mode-only plan mutations and atomic `planRevision === approvedPlanRevision`.
 * - Stores payload-fingerprinted immutable receipts in `step_receipts` for safe idempotent MCP retries.
 */
export class RuntimeStore {
    db;
    constructor(dbPath = ":memory:") {
        if (dbPath !== ":memory:") {
            mkdirSync(dirname(dbPath), { recursive: true });
        }
        this.db = new DatabaseSync(dbPath);
        this.db.exec("PRAGMA journal_mode = WAL;");
        this.db.exec("PRAGMA busy_timeout = 5000;");
        this.db.exec("PRAGMA foreign_keys = ON;");
        this.migrate();
    }
    migrate() {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS cached_issues (
        scope TEXT NOT NULL,
        card_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, card_id)
      );

      CREATE TABLE IF NOT EXISTS sync_state (
        scope TEXT PRIMARY KEY,
        validator TEXT,
        last_synced_at TEXT,
        last_error TEXT,
        rate_limit_remaining INTEGER,
        rate_limit_reset_at TEXT,
        viewer_login TEXT
      );

      CREATE TABLE IF NOT EXISTS card_execution (
        card_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'idle',
        mode TEXT,
        step_id TEXT,
        step_token_hash TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        plan_markdown TEXT,
        plan_revision INTEGER NOT NULL DEFAULT 0,
        approved_plan_revision INTEGER,
        active_thread_id TEXT,
        active_thread_url TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        base_sha TEXT,
        target_pr_id TEXT,
        target_pr_number INTEGER,
        reported_pr_url TEXT,
        reported_pr_at TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        started_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS execution_events (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_execution_events_card ON execution_events(card_id, at DESC);

      CREATE TABLE IF NOT EXISTS step_receipts (
        step_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        card_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        reported_status TEXT NOT NULL,
        payload_hash TEXT NOT NULL DEFAULT '',
        response_json TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        PRIMARY KEY (step_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS card_priorities (
        scope TEXT NOT NULL,
        card_id TEXT NOT NULL,
        rank INTEGER NOT NULL,
        PRIMARY KEY (scope, card_id)
      );

      CREATE TABLE IF NOT EXISTS custom_lanes (
        scope TEXT NOT NULL,
        lane_id TEXT NOT NULL,
        label TEXT NOT NULL,
        anchor TEXT NOT NULL DEFAULT 'after_queue',
        position INTEGER NOT NULL DEFAULT 0,
        on_drop TEXT NOT NULL DEFAULT 'park',
        instruction TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (scope, lane_id)
      );

      CREATE TABLE IF NOT EXISTS card_artifacts(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, card_id TEXT NOT NULL, lane_id TEXT NOT NULL,
        stage_kind TEXT NOT NULL, revision INTEGER NOT NULL, markdown TEXT NOT NULL,
        source TEXT NOT NULL, feedback TEXT, thread_id TEXT, thread_url TEXT, upstream_artifact_id TEXT,
        viewed_at TEXT, approved_at TEXT, created_at TEXT NOT NULL,
        UNIQUE(card_id, lane_id, revision));

      CREATE TABLE IF NOT EXISTS card_placements (
        scope TEXT NOT NULL,
        card_id TEXT NOT NULL,
        lane_id TEXT NOT NULL,
        rank INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, card_id),
        FOREIGN KEY (scope, lane_id)
          REFERENCES custom_lanes(scope, lane_id)
          ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_card_placements_lane ON card_placements(scope, lane_id, rank);

      CREATE TABLE IF NOT EXISTS transition_instructions (
        scope TEXT NOT NULL,
        transition_key TEXT NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, transition_key)
      );
    `);
        // Backwards-compatible column additions for existing databases
        this.ensureColumn("card_execution", "scope", "TEXT NOT NULL DEFAULT ''");
        this.ensureColumn("card_execution", "target_pr_id", "TEXT");
        this.ensureColumn("card_execution", "reported_pr_at", "TEXT");
        // Backfill once so later execution changes cannot revive a legacy report.
        this.db.exec("UPDATE card_execution SET reported_pr_at = updated_at WHERE reported_pr_url IS NOT NULL AND reported_pr_at IS NULL");
        this.ensureColumn("step_receipts", "payload_hash", "TEXT NOT NULL DEFAULT ''");
        this.ensureColumn("step_receipts", "response_json", "TEXT NOT NULL DEFAULT ''");
        // System lane a drag-reorder rank was set in (legacy rows: NULL, treated as `queue`)
        this.ensureColumn("card_priorities", "lane", "TEXT");
        this.ensureColumn("custom_lanes", "stage_kind", "TEXT");
        this.ensureColumn("custom_lanes", "artifact_path", "TEXT");
        this.ensureColumn("card_execution", "stage_lane_id", "TEXT");
        this.ensureColumn("card_execution", "stage_kind", "TEXT");
        this.ensureColumn("card_execution", "stage_upstream_artifact_id", "TEXT");
        this.ensureColumn("card_execution", "stage_feedback", "TEXT");
    }
    ensureColumn(table, col, definition) {
        const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
        if (!cols.some((c) => c.name === col)) {
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition}`);
        }
    }
    // ── Snapshot + Scoped Active Card Preservation ────────────────────────────
    /**
     * Card IDs that must survive a snapshot sync even when they fall outside the fetched window:
     * cards with local execution state (non-idle or a worktree) and cards parked in a custom column.
     * Strictly scoped to this repository.
     */
    listActiveCardIds(scope) {
        const rows = this.db
            .prepare(`SELECT card_id FROM card_execution
         WHERE scope = ? AND (status != 'idle' OR worktree_path IS NOT NULL)
         UNION
         SELECT card_id FROM card_placements WHERE scope = ?`)
            .all(scope, scope);
        return rows.map((r) => r.card_id);
    }
    /** Return executions in `running` or `needs_you` with a live T3 thread for reconciliation. */
    listLiveThreadExecutions(scope) {
        const rows = this.db
            .prepare(`SELECT card_id, step_id, active_thread_id, status, updated_at FROM card_execution
         WHERE scope = ? AND status IN ('running', 'needs_you') AND active_thread_id IS NOT NULL AND step_id IS NOT NULL`)
            .all(scope);
        return rows.map((r) => ({
            cardId: r.card_id,
            stepId: r.step_id,
            threadId: r.active_thread_id,
            status: r.status,
            updatedAt: r.updated_at,
        }));
    }
    saveSnapshot(scope, issues, meta) {
        const now = new Date().toISOString();
        const incomingIds = new Set(issues.map((i) => i.id));
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const existingRows = this.db
                .prepare(`SELECT card_id, payload_json, updated_at FROM cached_issues WHERE scope = ?`)
                .all(scope);
            const existingById = new Map();
            const preserved = [];
            for (const row of existingRows) {
                try {
                    existingById.set(row.card_id, JSON.parse(row.payload_json));
                }
                catch {
                    // Ignore malformed row
                }
                if (meta.preserveIds?.has(row.card_id) && !incomingIds.has(row.card_id)) {
                    preserved.push(row);
                }
            }
            this.db.prepare(`DELETE FROM cached_issues WHERE scope = ?`).run(scope);
            const insert = this.db.prepare(`INSERT INTO cached_issues (scope, card_id, payload_json, updated_at) VALUES (?, ?, ?, ?)`);
            for (const issue of issues) {
                // Re-merge any fresher dependency verification persisted concurrently while sync was in flight
                const existing = existingById.get(issue.id);
                const merged = existing &&
                    existing.dependenciesCheckedAt &&
                    (!issue.dependenciesCheckedAt || existing.dependenciesCheckedAt > issue.dependenciesCheckedAt)
                    ? {
                        ...issue,
                        dependencyStatus: existing.dependencyStatus,
                        dependenciesCheckedAt: existing.dependenciesCheckedAt,
                        dependencies: existing.dependencies,
                    }
                    : issue;
                insert.run(scope, merged.id, JSON.stringify(merged), merged.updatedAt);
            }
            for (const row of preserved) {
                insert.run(scope, row.card_id, row.payload_json, row.updated_at);
            }
            this.db
                .prepare(`INSERT INTO sync_state (scope, validator, last_synced_at, last_error, rate_limit_remaining, rate_limit_reset_at, viewer_login)
           VALUES (?, ?, ?, NULL, ?, ?, ?)
           ON CONFLICT(scope) DO UPDATE SET
             validator = COALESCE(excluded.validator, sync_state.validator),
             last_synced_at = excluded.last_synced_at,
             last_error = NULL,
             rate_limit_remaining = COALESCE(excluded.rate_limit_remaining, sync_state.rate_limit_remaining),
             rate_limit_reset_at = COALESCE(excluded.rate_limit_reset_at, sync_state.rate_limit_reset_at),
             viewer_login = COALESCE(excluded.viewer_login, sync_state.viewer_login)`)
                .run(scope, meta.validator ?? null, now, meta.rateLimitRemaining ?? null, meta.rateLimitResetAt ?? null, meta.viewerLogin ?? null);
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    upsertCachedIssue(scope, issue) {
        this.db
            .prepare(`INSERT INTO cached_issues (scope, card_id, payload_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, card_id) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`)
            .run(scope, issue.id, JSON.stringify(issue), issue.updatedAt);
    }
    recordSyncError(scope, errorMessage) {
        this.db
            .prepare(`INSERT INTO sync_state (scope, last_error)
         VALUES (?, ?)
         ON CONFLICT(scope) DO UPDATE SET last_error = excluded.last_error`)
            .run(scope, errorMessage);
    }
    recordRateLimit(scope, remaining, resetAt, errorMessage) {
        this.db
            .prepare(`INSERT INTO sync_state (scope, last_error, rate_limit_remaining, rate_limit_reset_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           last_error = excluded.last_error,
           rate_limit_remaining = excluded.rate_limit_remaining,
           rate_limit_reset_at = excluded.rate_limit_reset_at`)
            .run(scope, errorMessage, remaining, resetAt);
    }
    loadSnapshot(scope) {
        const rows = this.db
            .prepare(`SELECT payload_json FROM cached_issues WHERE scope = ? ORDER BY updated_at DESC`)
            .all(scope);
        return rows.map((r) => JSON.parse(r.payload_json));
    }
    getSyncState(scope) {
        const row = this.db
            .prepare(`SELECT * FROM sync_state WHERE scope = ?`)
            .get(scope);
        return {
            validator: row?.["validator"] ? String(row["validator"]) : null,
            lastSyncedAt: row?.["last_synced_at"] ? String(row["last_synced_at"]) : null,
            lastError: row?.["last_error"] ? String(row["last_error"]) : null,
            rateLimitRemaining: typeof row?.["rate_limit_remaining"] === "number" ? row["rate_limit_remaining"] : null,
            rateLimitResetAt: row?.["rate_limit_reset_at"] ? String(row["rate_limit_reset_at"]) : null,
            viewerLogin: row?.["viewer_login"] ? String(row["viewer_login"]) : null,
        };
    }
    // ── Local Queue Priority Ordering (Drag-and-Drop) ─────────────────────────
    getPriorities(scope) {
        const rows = this.db
            .prepare(`SELECT card_id, rank, lane FROM card_priorities WHERE scope = ? ORDER BY rank ASC`)
            .all(scope);
        return new Map(rows.map((r) => [r.card_id, { rank: r.rank, lane: (r.lane ?? "queue") }]));
    }
    /** Persist a drag-reorder within one system lane; ranks only apply while a card stays in that lane. */
    setPriorityOrder(scope, lane, orderedCardIds) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const upsert = this.db.prepare(`INSERT INTO card_priorities (scope, card_id, rank, lane)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, card_id) DO UPDATE SET rank = excluded.rank, lane = excluded.lane`);
            orderedCardIds.forEach((id, idx) => upsert.run(scope, id, idx, lane));
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    // ── Local Custom Columns, Card Placements & Transition Instructions ───────
    listCustomLanes(scope) {
        const rows = this.db
            .prepare(`SELECT lane_id, label, anchor, position, on_drop, instruction, stage_kind, artifact_path
         FROM custom_lanes WHERE scope = ?
         ORDER BY position ASC, lane_id ASC`)
            .all(scope);
        return rows.map(mapCustomLaneRow);
    }
    getCustomLane(scope, laneId) {
        const row = this.db
            .prepare(`SELECT lane_id, label, anchor, position, on_drop, instruction, stage_kind, artifact_path
         FROM custom_lanes WHERE scope = ? AND lane_id = ?`)
            .get(scope, laneId);
        return row ? mapCustomLaneRow(row) : null;
    }
    /** Validate an artifact path template and ensure no other stage lane in the scope uses it. */
    validateArtifactPath(scope, raw, selfLaneId) {
        if (raw === null || raw === undefined)
            return null;
        const p = raw.trim();
        if (!p)
            return null;
        const segments = p.split(/[\\/]/);
        if (p.length > 200 ||
            p.includes("\0") ||
            p.startsWith("/") ||
            p.startsWith("\\") ||
            /^[A-Za-z]:/.test(p) ||
            segments.some((seg) => seg === "..")) {
            throw new Error("Invalid artifact path: it must be relative and must not contain '..'.");
        }
        if (segments.some((seg) => seg.toLowerCase() === ".git")) {
            throw new Error("Invalid artifact path: it must not write inside a .git directory.");
        }
        // Compare normalized forms, so `docs/./x.md` and `docs/x.md` are the same file.
        const norm = (s) => posix.normalize(s.trim());
        const others = this.db
            .prepare(`SELECT artifact_path FROM custom_lanes
         WHERE scope = ? AND stage_kind IS NOT NULL AND artifact_path IS NOT NULL AND lane_id != ?`)
            .all(scope, selfLaneId ?? "");
        if (others.some((r) => norm(String(r.artifact_path)) === norm(p))) {
            throw new Error("Invalid artifact path: another stage column already uses this path.");
        }
        return p;
    }
    /** Insert a lane inside an already-open transaction. */
    insertCustomLaneTx(scope, input) {
        const label = input.label.trim();
        if (!label || label.length > 40) {
            throw new Error("Column name must be between 1 and 40 characters.");
        }
        const anchor = input.anchor && isCustomLaneAnchor(input.anchor) ? input.anchor : "after_queue";
        const stageKind = isStageKind(input.stageKind) ? input.stageKind : null;
        if (stageKind && anchor !== "after_queue") {
            throw new Error("Stage columns must be placed after Queue");
        }
        const onDrop = stageKind
            ? "plan"
            : input.onDrop && isCustomLaneDropAction(input.onDrop)
                ? input.onDrop
                : "park";
        const instruction = (input.instruction ?? "").trim().slice(0, 4000);
        const validatedPath = this.validateArtifactPath(scope, input.artifactPath, null);
        const artifactPath = stageKind ? validatedPath : null;
        const countRow = this.db
            .prepare(`SELECT COUNT(*) AS cnt FROM custom_lanes WHERE scope = ?`)
            .get(scope);
        if (Number(countRow.cnt ?? 0) >= MAX_CUSTOM_LANES) {
            throw new Error("Maximum of 6 custom columns per project reached.");
        }
        const posRow = this.db
            .prepare(`SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM custom_lanes WHERE scope = ? AND anchor = ?`)
            .get(scope, anchor);
        const laneId = `custom:${randomBytes(4).toString("hex")}`;
        const position = Number(posRow.nextPos ?? 0);
        this.db
            .prepare(`INSERT INTO custom_lanes (scope, lane_id, label, anchor, position, on_drop, instruction, stage_kind, artifact_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(scope, laneId, label, anchor, position, onDrop, instruction, stageKind, artifactPath);
        return { id: laneId, label, anchor, position, onDrop, instruction, stageKind, artifactPath };
    }
    createCustomLane(scope, input) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const lane = this.insertCustomLaneTx(scope, input);
            this.db.exec("COMMIT");
            return lane;
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /** Create the Plan (or Design + Plan) stage columns atomically. */
    createStagePreset(scope, preset) {
        const kinds = preset === "plan" ? ["plan"] : ["design", "plan"];
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const countRow = this.db
                .prepare(`SELECT COUNT(*) AS cnt FROM custom_lanes WHERE scope = ?`)
                .get(scope);
            const free = MAX_CUSTOM_LANES - Number(countRow.cnt ?? 0);
            if (free < kinds.length) {
                throw new Error(`Needs ${kinds.length} free columns (have ${Math.max(free, 0)})`);
            }
            const lanes = kinds.map((kind) => this.insertCustomLaneTx(scope, {
                label: kind === "design" ? "Design" : "Plan",
                anchor: "after_queue",
                onDrop: "plan",
                stageKind: kind,
            }));
            this.db.exec("COMMIT");
            return lanes;
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    updateCustomLane(scope, laneId, patch) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const existing = this.getCustomLane(scope, laneId);
            if (!existing) {
                throw new Error(`Custom column not found: ${laneId}`);
            }
            const label = patch.label !== undefined ? patch.label.trim() : existing.label;
            if (!label || label.length > 40) {
                throw new Error("Column name must be between 1 and 40 characters.");
            }
            const anchor = patch.anchor !== undefined && isCustomLaneAnchor(patch.anchor) ? patch.anchor : existing.anchor;
            const onDrop = patch.onDrop !== undefined && isCustomLaneDropAction(patch.onDrop)
                ? patch.onDrop
                : existing.onDrop;
            if (existing.stageKind && anchor !== existing.anchor) {
                throw new Error("Stage columns cannot be moved.");
            }
            if (existing.stageKind && onDrop !== existing.onDrop) {
                throw new Error("Stage columns always plan on drop.");
            }
            const instruction = patch.instruction !== undefined
                ? patch.instruction.trim().slice(0, 4000)
                : existing.instruction;
            let artifactPath = existing.artifactPath;
            if (patch.artifactPath !== undefined) {
                const validated = this.validateArtifactPath(scope, patch.artifactPath, laneId);
                artifactPath = existing.stageKind ? validated : null;
            }
            let position = existing.position;
            if (anchor !== existing.anchor) {
                const posRow = this.db
                    .prepare(`SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM custom_lanes WHERE scope = ? AND anchor = ?`)
                    .get(scope, anchor);
                position = Number(posRow.nextPos ?? 0);
            }
            this.db
                .prepare(`UPDATE custom_lanes
           SET label = ?, anchor = ?, position = ?, on_drop = ?, instruction = ?, artifact_path = ?
           WHERE scope = ? AND lane_id = ?`)
                .run(label, anchor, position, onDrop, instruction, artifactPath, scope, laneId);
            this.db.exec("COMMIT");
            return {
                id: existing.id,
                label,
                anchor,
                position,
                onDrop,
                instruction,
                stageKind: existing.stageKind,
                artifactPath,
            };
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    deleteCustomLane(scope, laneId) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const busy = this.db
                .prepare(`SELECT 1 AS found FROM card_execution
           WHERE scope = ? AND stage_lane_id = ?
             AND status IN ('starting', 'running', 'stopping', 'needs_you') LIMIT 1`)
                .get(scope, laneId);
            if (busy?.found === 1) {
                throw new Error("Stop the agent in this column first");
            }
            const countRow = this.db
                .prepare(`SELECT COUNT(*) AS cnt FROM card_placements WHERE scope = ? AND lane_id = ?`)
                .get(scope, laneId);
            const returnedCards = Number(countRow.cnt ?? 0);
            // A card that rested in this stage (ready, stopped or failed) would keep a dead stage step and stay
            // `needs_you`: return it to idle with no stage lane. The FK cascade also drops placements; this is explicit.
            this.db
                .prepare(`UPDATE card_execution SET status = 'idle', step_token_hash = NULL, summary = NULL,
             stage_lane_id = NULL, stage_kind = NULL, stage_upstream_artifact_id = NULL, stage_feedback = NULL
           WHERE scope = ? AND stage_lane_id = ? AND status IN ('plan_ready', 'stopped', 'failed')`)
                .run(scope, laneId);
            this.db.prepare(`DELETE FROM card_placements WHERE scope = ? AND lane_id = ?`).run(scope, laneId);
            const res = this.db
                .prepare(`DELETE FROM custom_lanes WHERE scope = ? AND lane_id = ?`)
                .run(scope, laneId);
            this.db.exec("COMMIT");
            return { deleted: Number(res.changes) > 0, returnedCards };
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    getCardPlacements(scope) {
        const rows = this.db
            .prepare(`SELECT card_id, lane_id, rank FROM card_placements WHERE scope = ?`)
            .all(scope);
        return new Map(rows.map((r) => [r.card_id, { laneId: r.lane_id, rank: Number(r.rank ?? 0) }]));
    }
    getCardPlacement(scope, cardId) {
        const row = this.db
            .prepare(`SELECT lane_id FROM card_placements WHERE scope = ? AND card_id = ?`)
            .get(scope, cardId);
        return row?.lane_id ? row.lane_id : null;
    }
    setCardPlacement(scope, cardId, laneId) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (laneId === null) {
                this.db.prepare(`DELETE FROM card_placements WHERE scope = ? AND card_id = ?`).run(scope, cardId);
                this.db.exec("COMMIT");
                return;
            }
            const lane = this.getCustomLane(scope, laneId);
            if (!lane) {
                throw new Error(`Custom column not found: ${laneId}`);
            }
            const rankRow = this.db
                .prepare(`SELECT COALESCE(MAX(rank), -1) + 1 AS nextRank FROM card_placements WHERE scope = ? AND lane_id = ?`)
                .get(scope, laneId);
            this.db
                .prepare(`INSERT INTO card_placements (scope, card_id, lane_id, rank)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(scope, card_id) DO UPDATE SET lane_id = excluded.lane_id, rank = excluded.rank`)
                .run(scope, cardId, laneId, Number(rankRow.nextRank ?? 0));
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    reorderCustomLane(scope, laneId, orderedCardIds) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const lane = this.getCustomLane(scope, laneId);
            if (!lane) {
                throw new Error(`Custom column not found: ${laneId}`);
            }
            const update = this.db.prepare(`UPDATE card_placements SET rank = ? WHERE scope = ? AND lane_id = ? AND card_id = ?`);
            orderedCardIds.forEach((cardId, idx) => update.run(idx, scope, laneId, cardId));
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    getTransitionInstructions(scope) {
        const rows = this.db
            .prepare(`SELECT transition_key, instruction FROM transition_instructions WHERE scope = ?`)
            .all(scope);
        const out = {};
        for (const row of rows) {
            if (isTransitionKey(row.transition_key) && row.instruction.trim()) {
                out[row.transition_key] = row.instruction;
            }
        }
        return out;
    }
    setTransitionInstructions(scope, patch) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const upsert = this.db.prepare(`INSERT INTO transition_instructions (scope, transition_key, instruction, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, transition_key) DO UPDATE SET
           instruction = excluded.instruction,
           updated_at = excluded.updated_at`);
            const del = this.db.prepare(`DELETE FROM transition_instructions WHERE scope = ? AND transition_key = ?`);
            for (const key of ["plan", "build", "fix", "resume"]) {
                if (patch[key] === undefined)
                    continue;
                const val = String(patch[key]).trim().slice(0, 4000);
                if (val)
                    upsert.run(scope, key, val, now);
                else
                    del.run(scope, key);
            }
            this.db.exec("COMMIT");
            return this.getTransitionInstructions(scope);
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    // ── Scoped Startup Crash Recovery ─────────────────────────────────────────
    reconcileAfterRestart(scope) {
        const now = new Date().toISOString();
        const affected = [];
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const stale = this.db
                .prepare(`SELECT card_id, status FROM card_execution
           WHERE scope = ? AND status IN ('starting', 'stopping')`)
                .all(scope);
            for (const row of stale) {
                this.db
                    .prepare(`UPDATE card_execution
             SET status = 'orphaned', step_token_hash = NULL,
                 summary = ?, updated_at = ?
             WHERE card_id = ? AND scope = ?`)
                    .run(`Server restarted while ${row.status}; verify thread state before retrying.`, now, row.card_id, scope);
                this.appendEventInTx(row.card_id, "orphaned", `Quarantined after restart (was ${row.status})`);
                affected.push(row.card_id);
            }
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
        return affected;
    }
    // ── Transactional Step Lifecycle ──────────────────────────────────────────
    getExecution(cardId) {
        const row = this.db
            .prepare(`SELECT * FROM card_execution WHERE card_id = ?`)
            .get(cardId);
        const events = this.getEvents(cardId);
        if (!row) {
            return {
                cardId,
                status: "idle",
                mode: null,
                stepId: null,
                attempt: 0,
                summary: null,
                planMarkdown: null,
                planRevision: 0,
                approvedPlanRevision: null,
                activeThreadId: null,
                activeThreadUrl: null,
                worktreePath: null,
                branchName: null,
                baseSha: null,
                targetPrId: null,
                targetPrNumber: null,
                reportedPrUrl: null,
                reportedPrAt: null,
                stageLaneId: null,
                stageKind: null,
                stageUpstreamArtifactId: null,
                stageFeedback: null,
                costUsd: 0,
                startedAt: null,
                updatedAt: new Date(0).toISOString(),
                events,
            };
        }
        return {
            cardId: String(row["card_id"]),
            status: String(row["status"]),
            mode: row["mode"] ? String(row["mode"]) : null,
            stepId: row["step_id"] ? String(row["step_id"]) : null,
            attempt: Number(row["attempt"] ?? 0),
            summary: row["summary"] ? String(row["summary"]) : null,
            planMarkdown: row["plan_markdown"] ? String(row["plan_markdown"]) : null,
            planRevision: Number(row["plan_revision"] ?? 0),
            approvedPlanRevision: typeof row["approved_plan_revision"] === "number" ? row["approved_plan_revision"] : null,
            activeThreadId: row["active_thread_id"] ? String(row["active_thread_id"]) : null,
            activeThreadUrl: row["active_thread_url"] ? String(row["active_thread_url"]) : null,
            worktreePath: row["worktree_path"] ? String(row["worktree_path"]) : null,
            branchName: row["branch_name"] ? String(row["branch_name"]) : null,
            baseSha: row["base_sha"] ? String(row["base_sha"]) : null,
            targetPrId: row["target_pr_id"] ? String(row["target_pr_id"]) : null,
            targetPrNumber: typeof row["target_pr_number"] === "number" ? row["target_pr_number"] : null,
            reportedPrUrl: row["reported_pr_url"] ? String(row["reported_pr_url"]) : null,
            reportedPrAt: row["reported_pr_at"] ? String(row["reported_pr_at"]) : null,
            stageLaneId: row["stage_lane_id"] ? String(row["stage_lane_id"]) : null,
            stageKind: isStageKind(row["stage_kind"]) ? row["stage_kind"] : null,
            stageUpstreamArtifactId: row["stage_upstream_artifact_id"]
                ? String(row["stage_upstream_artifact_id"])
                : null,
            stageFeedback: row["stage_feedback"] ? String(row["stage_feedback"]) : null,
            costUsd: Number(row["cost_usd"] ?? 0),
            startedAt: row["started_at"] ? String(row["started_at"]) : null,
            updatedAt: String(row["updated_at"]),
            events,
        };
    }
    /**
     * Atomically claim a card into `starting` BEFORE worktree provisioning.
     * Rejects if `starting`, `running`, `stopping`, or `orphaned` (must confirm stop first!).
     * Clears stale `active_thread_id`, `active_thread_url`, and `reported_pr_url` so a Stop during
     * startup can NEVER hit a previous attempt's thread!
     */
    claimStep(input) {
        const now = new Date().toISOString();
        const stepId = `step_${randomUUID().slice(0, 12)}`;
        const stepToken = randomBytes(24).toString("base64url");
        const tokenHash = sha256Hex(stepToken);
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const existing = this.db
                .prepare(`SELECT status, attempt, plan_markdown, plan_revision, approved_plan_revision, active_thread_id
           FROM card_execution WHERE card_id = ?`)
                .get(input.cardId);
            const curStatus = existing ? String(existing["status"]) : "idle";
            const label = input.cardLabel ?? input.cardId;
            if (curStatus === "starting" ||
                curStatus === "running" ||
                curStatus === "stopping" ||
                curStatus === "orphaned") {
                throw new Error(curStatus === "orphaned"
                    ? `${label} has an unconfirmed orphaned thread. Confirm stop before starting a new run.`
                    : `${label} already has an active step (${curStatus}).`);
            }
            if (curStatus === "needs_you" && existing?.["active_thread_id"]) {
                throw new Error(`${label} is waiting for your input in its T3 Code thread. Reply to it, or Stop it, before starting a new run.`);
            }
            let approved;
            if (input.approveArtifactId !== undefined) {
                const approvedAtOf = (id) => this.db.prepare(`SELECT approved_at FROM card_artifacts WHERE id = ?`).get(id)?.approved_at ?? null;
                const prior = approvedAtOf(input.approveArtifactId);
                this.setArtifactApprovedTx(input.approveArtifactId, input.approveExpectedRevision ?? -1);
                const written = approvedAtOf(input.approveArtifactId);
                if (prior === null && written !== null)
                    approved = { artifactId: input.approveArtifactId, approvedAt: written };
            }
            let stageKind = null;
            if (input.stageLaneId) {
                if (input.mode !== "plan") {
                    throw new Error("A stage column can only be claimed in plan mode.");
                }
                const stageLane = this.getCustomLane(input.scope, input.stageLaneId);
                if (!stageLane || !stageLane.stageKind) {
                    throw new Error(`Stage column not found: ${input.stageLaneId}`);
                }
                stageKind = stageLane.stageKind;
            }
            const curPlanRev = Number(existing?.["plan_revision"] ?? 0);
            let nextApprovedRev = typeof existing?.["approved_plan_revision"] === "number"
                ? existing["approved_plan_revision"]
                : null;
            if (input.requirePlanRevision !== undefined) {
                const hasPlan = Boolean(existing?.["plan_markdown"]);
                if (!hasPlan || curStatus !== "plan_ready" || curPlanRev !== input.requirePlanRevision) {
                    throw new Error(`Cannot approve plan for ${input.cardId}: no matching proposed plan (expected revision ${input.requirePlanRevision}, found status=${curStatus} rev=${curPlanRev}).`);
                }
                nextApprovedRev = curPlanRev;
            }
            const nextAttempt = Number(existing?.["attempt"] ?? 0) + 1;
            this.db
                .prepare(`INSERT INTO card_execution (
            card_id, scope, status, mode, step_id, step_token_hash, attempt, summary,
            plan_revision, approved_plan_revision,
            active_thread_id, active_thread_url, reported_pr_url,
            target_pr_id, target_pr_number, started_at, updated_at,
            stage_lane_id, stage_kind, stage_upstream_artifact_id, stage_feedback
          ) VALUES (?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(card_id) DO UPDATE SET
            scope = excluded.scope,
            status = 'starting',
            mode = excluded.mode,
            step_id = excluded.step_id,
            step_token_hash = excluded.step_token_hash,
            attempt = excluded.attempt,
            summary = excluded.summary,
            approved_plan_revision = excluded.approved_plan_revision,
            active_thread_id = NULL,
            active_thread_url = NULL,
            reported_pr_url = NULL, reported_pr_at = NULL,
            target_pr_id = excluded.target_pr_id,
            target_pr_number = excluded.target_pr_number,
            started_at = excluded.started_at,
            updated_at = excluded.updated_at,
            stage_lane_id = excluded.stage_lane_id,
            stage_kind = excluded.stage_kind,
            stage_upstream_artifact_id = excluded.stage_upstream_artifact_id,
            stage_feedback = excluded.stage_feedback`)
                .run(input.cardId, input.scope, input.mode, stepId, tokenHash, nextAttempt, `Starting ${input.mode} agent (attempt ${nextAttempt})…`, curPlanRev, nextApprovedRev, input.targetPrId ?? null, input.targetPrNumber ?? null, now, now, input.stageLaneId ?? null, stageKind, input.stageLaneId ? (input.stageUpstreamArtifactId ?? null) : null, input.stageLaneId ? (input.stageFeedback ?? null) : null);
            if (input.requirePlanRevision !== undefined) {
                this.appendEventInTx(input.cardId, "approved", `Approved plan revision #${curPlanRev}`);
            }
            if (input.stageLaneId) {
                this.upsertPlacementTx(input.scope, input.cardId, input.stageLaneId);
            }
            else {
                // Clear any custom column placement atomically when execution starts
                this.db.prepare(`DELETE FROM card_placements WHERE scope = ? AND card_id = ?`).run(input.scope, input.cardId);
            }
            this.appendEventInTx(input.cardId, "dispatched", `Dispatched ${input.mode} (attempt #${nextAttempt})`);
            this.db.exec("COMMIT");
            return approved ? { stepId, stepToken, attempt: nextAttempt, approved } : { stepId, stepToken, attempt: nextAttempt };
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /**
     * Revise (spec §3.5): claim a `plan` step that continues the artifact's own thread in its stage lane.
     * Accepts `plan_ready`, `idle`, `stopped` or `failed` only, never a card with a worktree, an open PR
     * or in Done (C11), and only for the lane's latest revision at `expectedRevision`.
     */
    claimReviseStep(input) {
        const now = new Date().toISOString();
        const stepId = `step_${randomUUID().slice(0, 12)}`;
        const stepToken = randomBytes(24).toString("base64url");
        const tokenHash = sha256Hex(stepToken);
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const label = input.cardLabel ?? input.cardId;
            const existing = this.db
                .prepare(`SELECT status, attempt FROM card_execution WHERE card_id = ?`)
                .get(input.cardId);
            const curStatus = existing?.status ?? "idle";
            if (curStatus === "orphaned") {
                throw new Error(`${label} has an unconfirmed orphaned thread. Confirm stop before revising.`);
            }
            if (curStatus === "starting" || curStatus === "running" || curStatus === "stopping") {
                throw new Error(`${label} already has an active step (${curStatus}).`);
            }
            if (curStatus !== "plan_ready" && curStatus !== "idle" && curStatus !== "stopped" && curStatus !== "failed") {
                throw new Error(`Cannot revise ${label} while it is ${curStatus}.`);
            }
            if (input.hasWorktreeOrPrOrClosed) {
                throw new Error(`Cannot revise ${label}: it already has a worktree, an open PR or is closed.`);
            }
            const row = this.db.prepare(`SELECT * FROM card_artifacts WHERE id = ?`).get(input.artifactId);
            if (!row || row.card_id !== input.cardId)
                throw new Error(`Artifact ${input.artifactId} not found.`);
            const maxRow = this.db
                .prepare(`SELECT MAX(revision) AS rev FROM card_artifacts WHERE card_id = ? AND lane_id = ?`)
                .get(row.card_id, row.lane_id);
            if (Number(maxRow.rev) !== row.revision || row.revision !== input.expectedRevision) {
                throw new Error(`Artifact revision changed (expected v${input.expectedRevision}, latest is v${Number(maxRow.rev)}).`);
            }
            const stageLane = this.getCustomLane(input.scope, row.lane_id);
            if (!stageLane || !stageLane.stageKind) {
                throw new Error(`Stage column not found: ${row.lane_id}`);
            }
            const nextAttempt = Number(existing?.attempt ?? 0) + 1;
            this.db
                .prepare(`INSERT INTO card_execution (
            card_id, scope, status, mode, step_id, step_token_hash, attempt, summary,
            active_thread_id, active_thread_url, reported_pr_url, target_pr_id, target_pr_number,
            started_at, updated_at, stage_lane_id, stage_kind, stage_upstream_artifact_id, stage_feedback
          ) VALUES (?, ?, 'starting', 'plan', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(card_id) DO UPDATE SET
            scope = excluded.scope,
            status = 'starting',
            mode = 'plan',
            step_id = excluded.step_id,
            step_token_hash = excluded.step_token_hash,
            attempt = excluded.attempt,
            summary = excluded.summary,
            active_thread_id = excluded.active_thread_id,
            active_thread_url = excluded.active_thread_url,
            reported_pr_url = NULL, reported_pr_at = NULL,
            target_pr_id = NULL,
            target_pr_number = NULL,
            started_at = excluded.started_at,
            updated_at = excluded.updated_at,
            stage_lane_id = excluded.stage_lane_id,
            stage_kind = excluded.stage_kind,
            stage_upstream_artifact_id = excluded.stage_upstream_artifact_id,
            stage_feedback = excluded.stage_feedback`)
                .run(input.cardId, input.scope, stepId, tokenHash, nextAttempt, `Revising ${row.stage_kind === "design" ? "spec" : "plan"} v${row.revision} (attempt ${nextAttempt})…`, row.thread_id, row.thread_url, now, now, row.lane_id, stageLane.stageKind, input.upstreamArtifactId, input.feedback);
            this.upsertPlacementTx(input.scope, input.cardId, row.lane_id);
            this.appendEventInTx(input.cardId, "dispatched", `Revise ${row.stage_kind === "design" ? "spec" : "plan"} v${row.revision} (attempt #${nextAttempt})`);
            this.db.exec("COMMIT");
            return { stepId, stepToken, attempt: nextAttempt, threadId: row.thread_id };
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /**
     * Atomically claim a `stopped` or `failed` card back into `starting` to continue its
     * existing T3 thread (`active_thread_id`, worktree, branch, and target PR are preserved),
     * minting a fresh per-step capability token for the resumed run.
     */
    claimResumeStep(input) {
        const now = new Date().toISOString();
        const stepId = `step_${randomUUID().slice(0, 12)}`;
        const stepToken = randomBytes(24).toString("base64url");
        const tokenHash = sha256Hex(stepToken);
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const existing = this.db
                .prepare(`SELECT status, mode, attempt, active_thread_id, active_thread_url, stage_lane_id
           FROM card_execution WHERE card_id = ?`)
                .get(input.cardId);
            const label = input.cardLabel ?? input.cardId;
            const curStatus = existing ? String(existing["status"]) : "idle";
            if (curStatus !== "stopped" && curStatus !== "failed") {
                throw new Error(`Cannot resume ${label}: card must be stopped or failed (currently ${curStatus}).`);
            }
            const threadId = existing?.["active_thread_id"] ? String(existing["active_thread_id"]) : null;
            if (!threadId) {
                throw new Error(`Cannot resume ${label}: no existing thread to continue.`);
            }
            const threadUrl = existing?.["active_thread_url"] ? String(existing["active_thread_url"]) : null;
            const mode = (existing?.["mode"] ? String(existing["mode"]) : "build");
            const nextAttempt = Number(existing?.["attempt"] ?? 0) + 1;
            this.db
                .prepare(`UPDATE card_execution
           SET scope = ?,
               status = 'starting',
               step_id = ?,
               step_token_hash = ?,
               attempt = ?,
               summary = ?,
               updated_at = ?
           WHERE card_id = ? AND status IN ('stopped', 'failed')`)
                .run(input.scope, stepId, tokenHash, nextAttempt, `Resuming ${mode} thread (attempt ${nextAttempt})…`, now, input.cardId);
            // A stage step resumes in its own column (also when it was parked, C9); any other resume leaves the custom column.
            const stageLaneId = existing?.["stage_lane_id"] ? String(existing["stage_lane_id"]) : null;
            if (stageLaneId === null) {
                this.db.prepare(`DELETE FROM card_placements WHERE scope = ? AND card_id = ?`).run(input.scope, input.cardId);
            }
            else {
                const placed = this.db
                    .prepare(`SELECT lane_id FROM card_placements WHERE scope = ? AND card_id = ?`)
                    .get(input.scope, input.cardId);
                // A deleted stage column (an orphaned step keeps its stage through the deletion) has nowhere to go back to.
                if (placed?.lane_id !== stageLaneId && this.getCustomLane(input.scope, stageLaneId)) {
                    this.upsertPlacementTx(input.scope, input.cardId, stageLaneId);
                }
            }
            this.appendEventInTx(input.cardId, "dispatched", `Resumed existing ${mode} thread (attempt #${nextAttempt})`);
            this.db.exec("COMMIT");
            return { stepId, stepToken, attempt: nextAttempt, mode, threadId, threadUrl };
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /**
     * Transition a `needs_you` (or `running`) step back to `running` after delivering an inline
     * user reply to its active thread. Preserves `step_token_hash` so the agent's existing token stays valid.
     */
    markNeedsYouReplied(cardId, stepId, summary) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const res = this.db
                .prepare(`UPDATE card_execution
           SET status = 'running',
               summary = ?,
               updated_at = ?
           WHERE card_id = ? AND step_id = ? AND status IN ('needs_you', 'running')`)
                .run(summary, now, cardId, stepId);
            if (Number(res.changes) > 0) {
                this.appendEventInTx(cardId, "dispatched", summary);
            }
            this.db.exec("COMMIT");
            return Number(res.changes) > 0;
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /** Attach provisioned worktree metadata strictly to an active `starting` step. */
    setStepWorktree(cardId, stepId, wt) {
        const now = new Date().toISOString();
        const res = this.db
            .prepare(`UPDATE card_execution
         SET worktree_path = ?, branch_name = ?, base_sha = ?, updated_at = ?
         WHERE card_id = ? AND step_id = ? AND status = 'starting'`)
            .run(wt.worktreePath, wt.branchName, wt.baseSha, now, cardId, stepId);
        return Number(res.changes) > 0;
    }
    /**
     * Conditional transition `starting -> running` after T3 thread launches.
     * Returns `false` if Stop fired while launch was in flight (recording the late thread ID if still on the same step).
     */
    attachLaunchedThread(cardId, stepId, threadId, threadUrl) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const row = this.db
                .prepare(`SELECT status, step_id, mode FROM card_execution WHERE card_id = ?`)
                .get(cardId);
            if (!row || row.step_id !== stepId || row.status !== "starting") {
                // Record late thread ID onto the same step so Stop/Orphan recovery never loses it!
                if (row && row.step_id === stepId) {
                    this.db
                        .prepare(`UPDATE card_execution
               SET active_thread_id = ?, active_thread_url = ?, updated_at = ?
               WHERE card_id = ? AND step_id = ?`)
                        .run(threadId, threadUrl, now, cardId, stepId);
                }
                this.db.exec("COMMIT");
                return false;
            }
            this.db
                .prepare(`UPDATE card_execution
           SET status = 'running',
               active_thread_id = ?,
               active_thread_url = ?,
               summary = ?,
               updated_at = ?
           WHERE card_id = ? AND step_id = ? AND status = 'starting'`)
                .run(threadId, threadUrl, `${row.mode ?? "agent"} running`, now, cardId, stepId);
            this.db.exec("COMMIT");
            return true;
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /** If stopping a late-launched thread fails, quarantine that exact step as `orphaned` with its thread ID preserved. */
    markOrphanedLateLaunch(cardId, stepId, threadId, threadUrl, summary) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            this.db
                .prepare(`UPDATE card_execution
           SET status = 'orphaned',
               step_token_hash = NULL,
               active_thread_id = ?,
               active_thread_url = ?,
               summary = ?,
               updated_at = ?
           WHERE card_id = ? AND step_id = ?`)
                .run(threadId, threadUrl, summary, now, cardId, stepId);
            this.appendEventInTx(cardId, "orphaned", summary);
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /**
     * Take back the approval a claim wrote, once its launch failed before any thread received it (C10).
     * Only that exact approval is cleared; the view it recorded stays. Returns whether it was cleared.
     */
    revertClaimApproval(approved) {
        const res = this.db
            .prepare(`UPDATE card_artifacts SET approved_at = NULL WHERE id = ? AND approved_at = ?`)
            .run(approved.artifactId, approved.approvedAt);
        return Number(res.changes) > 0;
    }
    /** Returns false when the step is no longer `starting` (a Stop got there first): nothing was changed. */
    markLaunchFailed(cardId, stepId, sanitizedMessage) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const res = this.db
                .prepare(`UPDATE card_execution
           SET status = 'failed', step_token_hash = NULL, summary = ?, updated_at = ?
           WHERE card_id = ? AND step_id = ? AND status = 'starting'`)
                .run(sanitizedMessage, now, cardId, stepId);
            const changed = Number(res.changes) > 0;
            if (changed) {
                this.appendEventInTx(cardId, "error", `Launch failed: ${sanitizedMessage}`);
            }
            this.db.exec("COMMIT");
            return changed;
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /**
     * A launch whose outcome is unknown (RPC timed out): T3 Code may have created the thread anyway,
     * so quarantine as `orphaned` until the user confirms Stop instead of allowing a second writer.
     */
    markLaunchOutcomeUnknown(cardId, stepId, summary) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const res = this.db
                .prepare(`UPDATE card_execution
           SET status = 'orphaned', step_token_hash = NULL, summary = ?, updated_at = ?
           WHERE card_id = ? AND step_id = ? AND status IN ('starting', 'stopping')`)
                .run(summary, now, cardId, stepId);
            if (Number(res.changes) > 0)
                this.appendEventInTx(cardId, "orphaned", summary);
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /** Begin stopping: transitions step into `stopping`, revokes token, returns stepId + threadId. */
    beginStop(scope, cardId) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const row = this.db
                .prepare(`SELECT status, step_id, active_thread_id FROM card_execution WHERE card_id = ?`)
                .get(cardId);
            const prev = row?.status ?? "idle";
            this.db
                .prepare(`INSERT INTO card_execution (card_id, scope, status, step_token_hash, summary, updated_at)
           VALUES (?, ?, 'stopping', NULL, 'Stopping agent…', ?)
           ON CONFLICT(card_id) DO UPDATE SET
             status = 'stopping',
             step_token_hash = NULL,
             summary = 'Stopping agent…',
             updated_at = excluded.updated_at`)
                .run(cardId, scope, now);
            this.db.exec("COMMIT");
            return {
                stepId: row?.step_id ?? null,
                threadId: row?.active_thread_id ?? null,
                previousStatus: prev,
            };
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /** Step-conditional completion of Stop so a stale stop can NEVER overwrite a newer attempt. */
    finishStop(cardId, stepId, finalStatus, summary) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const res = stepId !== null
                ? this.db
                    .prepare(`UPDATE card_execution
                 SET status = ?, step_token_hash = NULL, summary = ?, updated_at = ?
                 WHERE card_id = ? AND step_id = ? AND status = 'stopping'`)
                    .run(finalStatus, summary, now, cardId, stepId)
                : this.db
                    .prepare(`UPDATE card_execution
                 SET status = ?, step_token_hash = NULL, summary = ?, updated_at = ?
                 WHERE card_id = ? AND step_id IS NULL AND status = 'stopping'`)
                    .run(finalStatus, summary, now, cardId);
            if (Number(res.changes) > 0) {
                this.appendEventInTx(cardId, finalStatus === "orphaned" ? "orphaned" : "stopped", summary);
            }
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
        return this.getExecution(cardId);
    }
    /** Live thread reconciliation update (step-conditional). */
    reconcileThreadStatus(cardId, stepId, nextStatus, summary) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const keepToken = nextStatus === "needs_you";
            const res = this.db
                .prepare(`UPDATE card_execution
           SET status = ?,
               step_token_hash = CASE WHEN ? = 1 THEN step_token_hash ELSE NULL END,
               summary = ?,
               updated_at = ?
           WHERE card_id = ? AND step_id = ? AND status IN ('running', 'needs_you')`)
                .run(nextStatus, keepToken ? 1 : 0, summary, now, cardId, stepId);
            if (Number(res.changes) > 0) {
                this.appendEventInTx(cardId, nextStatus === "failed" ? "error" : nextStatus === "stopped" ? "stopped" : "status_report", summary);
            }
            this.db.exec("COMMIT");
            return Number(res.changes) > 0;
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /** Dismiss a non-active card (`stopped`/`failed`/`plan_ready`/`needs_you`) back to `idle` / Queue. */
    dismissToQueue(cardId) {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const row = this.db
                .prepare(`SELECT status FROM card_execution WHERE card_id = ?`)
                .get(cardId);
            const st = row?.status ?? "idle";
            if (st === "starting" || st === "running" || st === "stopping" || st === "orphaned") {
                throw new Error(`Cannot return card to Queue while status is ${st}.`);
            }
            this.db
                .prepare(`UPDATE card_execution
           SET status = 'idle',
               step_token_hash = NULL,
               summary = NULL,
               reported_pr_url = NULL, reported_pr_at = NULL,
               stage_lane_id = NULL, stage_kind = NULL,
               stage_upstream_artifact_id = NULL, stage_feedback = NULL,
               updated_at = ?
           WHERE card_id = ?`)
                .run(now, cardId);
            this.db.prepare(`DELETE FROM card_placements WHERE card_id = ?`).run(cardId);
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
        return this.getExecution(cardId);
    }
    /**
     * A manual move re-bases the card: finished (`plan_ready`/`stopped`/`failed`) executions return to
     * `idle` and drop stage context. Active and `orphaned` executions are untouched. Placements are not touched.
     */
    resetAfterMove(cardId) {
        this.db
            .prepare(`UPDATE card_execution
         SET status = 'idle', step_token_hash = NULL, summary = NULL, reported_pr_url = NULL, reported_pr_at = NULL,
             stage_lane_id = NULL, stage_kind = NULL,
             stage_upstream_artifact_id = NULL, stage_feedback = NULL,
             updated_at = ?
         WHERE card_id = ? AND status IN ('plan_ready', 'stopped', 'failed')`)
            .run(new Date().toISOString(), cardId);
    }
    clearWorktreeMetadata(cardId) {
        const now = new Date().toISOString();
        this.db
            .prepare(`UPDATE card_execution
         SET worktree_path = NULL, branch_name = NULL, base_sha = NULL,
             status = CASE WHEN status IN ('stopped', 'failed') THEN 'idle' ELSE status END,
             updated_at = ?
         WHERE card_id = ?`)
            .run(now, cardId);
        return this.getExecution(cardId);
    }
    /** Verify a per-step capability token across `starting`, `running`, and `needs_you`. */
    verifyStepToken(rawToken) {
        if (!rawToken || rawToken.length < 16)
            return null;
        const candidateHash = sha256Hex(rawToken);
        const rows = this.db
            .prepare(`SELECT card_id, step_id, mode, status, step_token_hash FROM card_execution
         WHERE status IN ('starting', 'running', 'needs_you') AND step_token_hash IS NOT NULL`)
            .all();
        for (const row of rows) {
            if (constantTimeHexEqual(candidateHash, row.step_token_hash)) {
                return {
                    cardId: row.card_id,
                    stepId: row.step_id,
                    mode: row.mode || "build",
                    status: row.status,
                };
            }
        }
        return null;
    }
    /**
     * Look up a prior completion receipt by `(rawToken, idempotencyKey)`.
     * Caller MUST verify `receipt.payloadHash === incomingPayloadHash` and return ONLY `receipt.responseJson`!
     */
    findMatchingReceipt(rawToken, idempotencyKey) {
        if (!rawToken || rawToken.length < 16)
            return null;
        const candidateHash = sha256Hex(rawToken);
        const rows = this.db
            .prepare(`SELECT card_id, step_id, token_hash, reported_status, payload_hash, response_json
         FROM step_receipts WHERE idempotency_key = ?`)
            .all(idempotencyKey);
        for (const row of rows) {
            if (constantTimeHexEqual(candidateHash, row.token_hash)) {
                return {
                    cardId: row.card_id,
                    stepId: row.step_id,
                    reportedStatus: row.reported_status,
                    payloadHash: row.payload_hash,
                    responseJson: row.response_json,
                };
            }
        }
        return null;
    }
    recordStepReport(input) {
        const now = new Date().toISOString();
        const tokenHash = sha256Hex(input.rawToken);
        const nextTokenHash = input.nextStatus === "needs_you" ? tokenHash : null;
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const dup = this.db
                .prepare(`SELECT 1 as found FROM step_receipts WHERE step_id = ? AND idempotency_key = ?`)
                .get(input.stepId, input.idempotencyKey);
            if (dup?.found === 1) {
                this.db.exec("COMMIT");
                return { applied: false, execution: this.getExecution(input.cardId) };
            }
            const current = this.db
                .prepare(`SELECT step_id, mode, status, plan_revision, scope, stage_lane_id, stage_kind,
                  stage_upstream_artifact_id, stage_feedback, active_thread_id, active_thread_url
           FROM card_execution WHERE card_id = ?`)
                .get(input.cardId);
            if (!current ||
                current.step_id !== input.stepId ||
                (current.status !== "starting" && current.status !== "running" && current.status !== "needs_you")) {
                this.db.exec("COMMIT");
                return { applied: false, execution: this.getExecution(input.cardId) };
            }
            if (input.nextStatus === "plan_ready" &&
                current.stage_lane_id &&
                !input.planMarkdown?.trim()) {
                throw new Error("plan_ready for a stage step requires planMarkdown");
            }
            this.db
                .prepare(`INSERT INTO step_receipts (step_id, idempotency_key, card_id, token_hash, reported_status, payload_hash, response_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(input.stepId, input.idempotencyKey, input.cardId, tokenHash, input.nextStatus, input.payloadHash, input.responseJson, now);
            // STRICT INVARIANT: ONLY a `plan` step reporting `plan_ready` may mutate `plan_markdown`!
            const isStageReport = input.nextStatus === "plan_ready" && Boolean(current.stage_lane_id) && isStageKind(current.stage_kind);
            const allowPlanMutation = !isStageReport &&
                current.mode === "plan" &&
                input.nextStatus === "plan_ready" &&
                Boolean(input.planMarkdown?.trim());
            const nextPlanRev = allowPlanMutation
                ? Number(current.plan_revision ?? 0) + 1
                : Number(current.plan_revision ?? 0);
            this.db
                .prepare(`UPDATE card_execution
           SET status = ?,
               step_token_hash = ?,
               summary = ?,
               plan_markdown = CASE WHEN ? = 1 THEN ? ELSE plan_markdown END,
               plan_revision = ?,
               approved_plan_revision = CASE WHEN ? = 1 THEN NULL ELSE approved_plan_revision END,
               reported_pr_url = COALESCE(?, reported_pr_url),
               reported_pr_at = COALESCE(?, reported_pr_at),
               updated_at = ?
           WHERE card_id = ? AND step_id = ?`)
                .run(input.nextStatus, nextTokenHash, input.summary, allowPlanMutation ? 1 : 0, allowPlanMutation ? (input.planMarkdown ?? null) : null, nextPlanRev, allowPlanMutation ? 1 : 0, input.prUrl ?? null, input.prUrl != null ? now : null, now, input.cardId, input.stepId);
            if (isStageReport && isStageKind(current.stage_kind)) {
                this.insertArtifactTx({
                    scope: String(current.scope),
                    cardId: input.cardId,
                    laneId: String(current.stage_lane_id),
                    stageKind: current.stage_kind,
                    markdown: input.planMarkdown ?? "",
                    source: "agent",
                    feedback: current.stage_feedback ?? null,
                    threadId: current.active_thread_id ?? null,
                    threadUrl: current.active_thread_url ?? null,
                    upstreamArtifactId: current.stage_upstream_artifact_id ?? null,
                });
            }
            this.appendEventInTx(input.cardId, "status_report", `[${input.nextStatus}] ${input.summary}`);
            this.db.exec("COMMIT");
            return { applied: true, execution: this.getExecution(input.cardId) };
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    insertArtifact(input) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const id = this.insertArtifactTx(input);
            this.db.exec("COMMIT");
            return this.getArtifact(id);
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }
    /** Non-transactional body of `insertArtifact`; the caller owns the surrounding transaction. */
    insertArtifactTx(input) {
        const id = `art_${randomUUID().slice(0, 12)}`;
        const now = new Date().toISOString();
        const row = this.db
            .prepare(`SELECT COALESCE(MAX(revision), 0) AS rev FROM card_artifacts WHERE card_id = ? AND lane_id = ?`)
            .get(input.cardId, input.laneId);
        const revision = Number(row.rev) + 1;
        this.db
            .prepare(`INSERT INTO card_artifacts (id, scope, card_id, lane_id, stage_kind, revision, markdown, source,
           feedback, thread_id, thread_url, upstream_artifact_id, viewed_at, approved_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`)
            .run(id, input.scope, input.cardId, input.laneId, input.stageKind, revision, input.markdown, input.source, input.feedback, input.threadId, input.threadUrl, input.upstreamArtifactId, now);
        return id;
    }
    listArtifacts(cardId) {
        const rows = this.db
            .prepare(`SELECT * FROM card_artifacts WHERE card_id = ? ORDER BY lane_id, revision`)
            .all(cardId);
        return rows.map(mapArtifactRow);
    }
    /** All artifacts in a scope grouped by card id, in one query (for the board view). */
    listArtifactsForScope(scope) {
        const rows = this.db
            .prepare(`SELECT * FROM card_artifacts WHERE scope = ? ORDER BY card_id, lane_id, revision`)
            .all(scope);
        const out = new Map();
        for (const r of rows) {
            const list = out.get(r.card_id) ?? [];
            list.push(mapArtifactRow(r));
            out.set(r.card_id, list);
        }
        return out;
    }
    getArtifact(id) {
        const row = this.db.prepare(`SELECT * FROM card_artifacts WHERE id = ?`).get(id);
        return row ? mapArtifactRow(row) : null;
    }
    /** Idempotent: keeps the first `viewed_at`. Returns whether the artifact exists. */
    markArtifactViewed(id) {
        const res = this.db
            .prepare(`UPDATE card_artifacts SET viewed_at = COALESCE(viewed_at, ?) WHERE id = ?`)
            .run(new Date().toISOString(), id);
        return Number(res.changes) > 0;
    }
    setArtifactApproved(id, expectedRevision) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            this.setArtifactApprovedTx(id, expectedRevision);
            this.db.exec("COMMIT");
        }
        catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
        return this.getArtifact(id);
    }
    /** Non-transactional body of `setArtifactApproved`; the caller owns the surrounding transaction. */
    setArtifactApprovedTx(id, expectedRevision) {
        const row = this.db.prepare(`SELECT * FROM card_artifacts WHERE id = ?`).get(id);
        if (!row)
            throw new Error(`Artifact ${id} not found.`);
        const maxRow = this.db
            .prepare(`SELECT MAX(revision) AS rev FROM card_artifacts WHERE card_id = ? AND lane_id = ?`)
            .get(row.card_id, row.lane_id);
        if (Number(maxRow.rev) !== row.revision) {
            throw new Error("Only the latest revision of a stage can be approved.");
        }
        if (row.revision !== expectedRevision) {
            throw new Error(`Artifact revision changed (expected v${expectedRevision}, found v${row.revision}).`);
        }
        // An approval always records a view, so it is tied to the revision the user saw (F2).
        const now = new Date().toISOString();
        this.db
            .prepare(`UPDATE card_artifacts SET approved_at = COALESCE(approved_at, ?), viewed_at = COALESCE(viewed_at, ?) WHERE id = ?`)
            .run(now, now, id);
    }
    /** Append the card to the end of a lane (or move it there), inside the caller's transaction. */
    upsertPlacementTx(scope, cardId, laneId) {
        const rankRow = this.db
            .prepare(`SELECT COALESCE(MAX(rank), -1) + 1 AS nextRank FROM card_placements WHERE scope = ? AND lane_id = ?`)
            .get(scope, laneId);
        this.db
            .prepare(`INSERT INTO card_placements (scope, card_id, lane_id, rank)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, card_id) DO UPDATE SET lane_id = excluded.lane_id, rank = excluded.rank`)
            .run(scope, cardId, laneId, Number(rankRow.nextRank ?? 0));
    }
    appendEventInTx(cardId, kind, summary) {
        this.db
            .prepare(`INSERT INTO execution_events (id, card_id, at, kind, summary) VALUES (?, ?, ?, ?, ?)`)
            .run(randomUUID(), cardId, new Date().toISOString(), kind, summary);
    }
    getEvents(cardId) {
        return this.db
            .prepare(`SELECT id, at, kind, summary FROM execution_events WHERE card_id = ? ORDER BY at DESC LIMIT 30`)
            .all(cardId);
    }
    close() {
        this.db.close();
    }
}
