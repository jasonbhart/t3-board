export class MemoryTrackerAdapter {
    kind = "memory";
    scope;
    nextNumber = 1;
    issues = new Map();
    lastSyncedAt = null;
    simulateDependencyError = false;
    constructor(options) {
        this.scope = options?.scope ?? "demo/t3-board";
        if (options?.seed) {
            this.seedDemoIssues();
        }
    }
    async sync() {
        this.lastSyncedAt = new Date().toISOString();
        return {
            changed: false,
            issues: [...this.issues.values()],
            health: this.getSyncHealth(),
        };
    }
    async listIssues() {
        return [...this.issues.values()];
    }
    async getIssue(cardIdOrKey) {
        const direct = this.issues.get(cardIdOrKey);
        if (direct)
            return direct;
        const norm = cardIdOrKey.trim().toLowerCase().replace(/^#/, "");
        for (const issue of this.issues.values()) {
            if (String(issue.number) === norm || issue.key.toLowerCase() === cardIdOrKey.toLowerCase()) {
                return issue;
            }
        }
        return null;
    }
    async verifyDependencies(cardId) {
        const issue = await this.getIssue(cardId);
        if (!issue)
            return null;
        const now = new Date().toISOString();
        if (this.simulateDependencyError) {
            const unknown = { ...issue, dependencyStatus: "unknown", dependenciesCheckedAt: now };
            this.issues.set(issue.id, unknown);
            return unknown;
        }
        const refreshedDeps = issue.dependencies.map((d) => {
            const target = this.issues.get(d.id);
            const st = target ? target.state : d.state;
            return { ...d, state: st, met: st === "closed" };
        });
        const verified = {
            ...issue,
            dependencyStatus: "verified",
            dependenciesCheckedAt: now,
            dependencies: refreshedDeps,
        };
        this.issues.set(issue.id, verified);
        return verified;
    }
    async fetchPrFixContext(prNumber, prRepository) {
        for (const issue of this.issues.values()) {
            const pr = issue.pullRequests.find((p) => p.number === prNumber && (!prRepository || p.repository === prRepository));
            if (pr && pr.headRef) {
                return {
                    prNumber: pr.number,
                    prUrl: pr.url,
                    headRef: pr.headRef,
                    headSha: pr.headSha,
                    failingChecks: pr.checksState === "failing" ? ["windows-unit-tests (FAILURE)"] : [],
                    reviewComments: pr.reviewState === "changes_requested"
                        ? ["@reviewer (CHANGES_REQUESTED): Please release file handle in finally block."]
                        : [],
                    mergeable: pr.mergeable,
                };
            }
        }
        return null;
    }
    async createIssue(input) {
        const num = this.nextNumber++;
        const now = new Date().toISOString();
        const id = `demo:${this.scope}#${num}`;
        const issue = {
            id,
            repoNodeId: "R_demo",
            number: num,
            key: `#${num}`,
            tracker: "memory",
            scope: this.scope,
            url: `https://github.com/${this.scope}/issues/${num}`,
            title: input.title,
            body: input.body,
            state: "open",
            author: "jason",
            labels: [],
            assignees: ["jason"],
            projectStatus: null,
            parentKey: null,
            subIssueProgress: null,
            dependencyStatus: "verified",
            dependenciesCheckedAt: now,
            dependencies: [],
            pullRequests: [],
            createdAt: now,
            updatedAt: now,
        };
        this.issues.set(id, issue);
        return issue;
    }
    getSyncHealth() {
        return {
            lastSyncedAt: this.lastSyncedAt,
            lastError: null,
            rateLimitRemaining: null,
            rateLimitResetAt: null,
            issueCount: this.issues.size,
            viewerLogin: "jason",
        };
    }
    // Test helpers
    setSimulateDependencyError(fail) {
        this.simulateDependencyError = fail;
    }
    attachPullRequest(cardId, pr) {
        const issue = this.issues.get(cardId);
        if (!issue)
            throw new Error(`Issue not found: ${cardId}`);
        const prs = issue.pullRequests.filter((p) => p.id !== pr.id);
        prs.push(pr);
        const updated = { ...issue, pullRequests: prs, updatedAt: new Date().toISOString() };
        this.issues.set(cardId, updated);
        return updated;
    }
    addDependency(cardId, blockerId) {
        const issue = this.issues.get(cardId);
        const blocker = this.issues.get(blockerId);
        if (!issue || !blocker)
            throw new Error("Issue or blocker not found");
        const updated = {
            ...issue,
            dependencyStatus: "verified",
            dependencies: [
                ...issue.dependencies,
                {
                    id: blocker.id,
                    key: blocker.key,
                    repository: blocker.scope,
                    title: blocker.title,
                    state: blocker.state,
                    met: blocker.state === "closed",
                },
            ],
        };
        this.issues.set(cardId, updated);
        return updated;
    }
    async setIssueState(cardId, state) {
        const issue = await this.getIssue(cardId);
        if (!issue)
            throw new Error(`Issue not found: ${cardId}`);
        const now = new Date().toISOString();
        const updated = {
            ...issue,
            state,
            updatedAt: now,
            closedAt: state === "closed" ? now : null,
        };
        this.issues.set(issue.id, updated);
        return updated;
    }
    async markPullRequestReady(cardId, prId) {
        const issue = await this.getIssue(cardId);
        if (!issue)
            throw new Error(`Issue not found: ${cardId}`);
        const pr = issue.pullRequests.find((p) => p.id === prId);
        if (!pr)
            throw new Error(`Pull request not found on ${issue.key}: ${prId}`);
        const updated = {
            ...issue,
            pullRequests: issue.pullRequests.map((p) => (p.id === prId ? { ...p, isDraft: false } : p)),
            updatedAt: new Date().toISOString(),
        };
        this.issues.set(issue.id, updated);
        return updated;
    }
    closeIssue(cardId) {
        const issue = this.issues.get(cardId);
        if (!issue)
            throw new Error(`Issue not found: ${cardId}`);
        const now = new Date().toISOString();
        const updated = { ...issue, state: "closed", updatedAt: now, closedAt: now };
        this.issues.set(cardId, updated);
        return updated;
    }
    seedDemoIssues() {
        const now = new Date().toISOString();
        const add = (partial) => {
            const num = this.nextNumber++;
            const id = `demo:${this.scope}#${num}`;
            const issue = {
                ...partial,
                author: partial.author ?? "jason",
                id,
                repoNodeId: "R_demo",
                number: num,
                key: `#${num}`,
                tracker: "memory",
                scope: this.scope,
                url: `https://github.com/${this.scope}/issues/${num}`,
                createdAt: now,
                updatedAt: now,
            };
            this.issues.set(id, issue);
            return issue;
        };
        const doneIssue = add({
            title: "Add RFC 8693 OAuth pairing & token storage",
            body: "Implement `t3-board pair` against `POST /oauth/token` with `0600` credential persistence.",
            state: "closed",
            closedAt: now,
            labels: ["auth"],
            assignees: ["jason"],
            projectStatus: null,
            parentKey: null,
            subIssueProgress: null,
            dependencyStatus: "verified",
            dependenciesCheckedAt: now,
            dependencies: [],
            pullRequests: [
                {
                    id: "PR_101",
                    number: 101,
                    repository: this.scope,
                    url: `https://github.com/${this.scope}/pull/101`,
                    title: "feat: RFC 8693 pairing client",
                    state: "merged",
                    isDraft: false,
                    isClosingPr: true,
                    headRef: "t3-board/1",
                    headSha: "abc101",
                    checksState: "passing",
                    reviewState: "approved",
                    mergeable: "mergeable",
                    mergedAt: now,
                    closedAt: now,
                },
            ],
        });
        add({
            title: "Fix flaky upload retry test on Windows",
            body: "### Problem\n`upload_retry_test.ts` times out intermittently when file handles are still open.\n\n```ts\nawait stream.close();\n```\n\n### Acceptance\n- [ ] Reproduce reliably\n- [ ] Release file descriptor before retry",
            state: "open",
            labels: ["bug"],
            assignees: ["jason"],
            projectStatus: null,
            parentKey: null,
            subIssueProgress: null,
            dependencyStatus: "verified",
            dependenciesCheckedAt: now,
            dependencies: [],
            pullRequests: [
                {
                    id: "PR_108",
                    number: 108,
                    repository: this.scope,
                    url: `https://github.com/${this.scope}/pull/108`,
                    title: "fix: close upload stream before retry",
                    state: "open",
                    isDraft: false,
                    isClosingPr: true,
                    headRef: "fix/upload-retry",
                    headSha: "def108",
                    checksState: "failing",
                    reviewState: "changes_requested",
                    mergeable: "mergeable",
                },
            ],
        });
        add({
            title: "Stream live thread status over T3 WS RPC",
            body: "Subscribe to `orchestration.subscribeShell` via paired WebSocket ticket so running/needs-you states update without polling.",
            state: "open",
            labels: ["enhancement"],
            assignees: ["jason"],
            projectStatus: null,
            parentKey: null,
            subIssueProgress: { completed: 2, total: 4 },
            dependencyStatus: "verified",
            dependenciesCheckedAt: now,
            dependencies: [
                {
                    id: doneIssue.id,
                    key: doneIssue.key,
                    repository: this.scope,
                    title: doneIssue.title,
                    state: "closed",
                    met: true,
                },
            ],
            pullRequests: [
                {
                    id: "PR_112",
                    number: 112,
                    repository: this.scope,
                    url: `https://github.com/${this.scope}/pull/112`,
                    title: "feat: live T3 WS RPC thread status subscription",
                    state: "open",
                    isDraft: false,
                    isClosingPr: true,
                    headRef: "t3-board/3",
                    headSha: "ghi112",
                    checksState: "passing",
                    reviewState: "approved",
                    mergeable: "mergeable",
                },
            ],
        });
        add({
            title: "Add keyboard shortcuts for quick triage",
            body: "Support `j`/`k` navigation, `Enter` to inspect, and `Esc` to close inside the Mission Control list.",
            state: "open",
            labels: ["ux"],
            assignees: ["jason"],
            projectStatus: null,
            parentKey: null,
            subIssueProgress: null,
            dependencyStatus: "verified",
            dependenciesCheckedAt: now,
            dependencies: [],
            pullRequests: [],
        });
        add({
            title: "Support T3 Host Extensions manifest (PR #34534)",
            body: "Package `t3-board` as a native cross-client T3 extension once upstream PR #34534 lands.",
            state: "open",
            labels: ["packaging"],
            assignees: [],
            projectStatus: null,
            parentKey: null,
            subIssueProgress: null,
            dependencyStatus: "verified",
            dependenciesCheckedAt: now,
            dependencies: [],
            pullRequests: [],
        });
    }
}
