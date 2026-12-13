import { T3_BOARD_VERSION } from "../version.js";
const VALID_REPORT_STATUSES = new Set(["plan_ready", "needs_you", "ready_for_review", "failed"]);
const MCP_TOOLS = [
    {
        name: "board_get_task",
        description: "Read the issue brief, approved plan, linked PR status, and dependencies for your assigned T3 Board step. Requires the per-step `stepToken` from your prompt.",
        inputSchema: {
            type: "object",
            properties: {
                stepToken: { type: "string", description: "Per-step capability token from your task prompt." },
            },
            required: ["stepToken"],
        },
    },
    {
        name: "board_report_status",
        description: "Report your step outcome (`plan_ready`, `needs_you`, `ready_for_review`, or `failed`) back to T3 Board. Idempotent per `idempotencyKey` and strictly scoped to your active step via `stepToken`.",
        inputSchema: {
            type: "object",
            properties: {
                stepToken: { type: "string", description: "Per-step capability token from your task prompt." },
                status: {
                    type: "string",
                    enum: ["plan_ready", "needs_you", "ready_for_review", "failed"],
                },
                summary: { type: "string", description: "Concise 1-2 sentence outcome or question for the human." },
                idempotencyKey: {
                    type: "string",
                    description: "Optional caller-chosen deduplication key (defaults to status + summary).",
                },
                planMarkdown: {
                    type: "string",
                    description: "Markdown implementation plan (required when status is `plan_ready`).",
                },
                prUrl: {
                    type: "string",
                    description: "Opened pull request URL (optional, for `ready_for_review`).",
                },
            },
            required: ["stepToken", "status", "summary"],
        },
    },
];
/**
 * Streamable HTTP JSON-RPC 2.0 MCP server (`/mcp`):
 * - Returns HTTP `202 Accepted` with empty body for JSON-RPC notifications.
 * - Returns MCP `isError: true` tool results for validation/auth failures (instead of raw protocol errors).
 * - Preserves per-step capability token across `needs_you` and supports exact idempotent retries.
 */
export class BoardMcpServer {
    control;
    constructor(control) {
        this.control = control;
    }
    async handleJsonRpc(req, bearerToken) {
        const isNotification = req.id === undefined && req.method.startsWith("notifications/");
        if (isNotification || req.method === "notifications/initialized") {
            return { httpStatus: 202, body: null };
        }
        const id = req.id ?? null;
        try {
            switch (req.method) {
                case "initialize":
                    return {
                        httpStatus: 200,
                        body: {
                            jsonrpc: "2.0",
                            id,
                            result: {
                                protocolVersion: "2025-03-26",
                                serverInfo: { name: "t3-board", version: T3_BOARD_VERSION },
                                capabilities: { tools: {} },
                            },
                        },
                    };
                case "tools/list":
                    return {
                        httpStatus: 200,
                        body: { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } },
                    };
                case "tools/call": {
                    const name = String(req.params?.["name"] ?? "");
                    const args = (req.params?.["arguments"] ?? {});
                    try {
                        const data = await this.callTool(name, args, bearerToken);
                        return {
                            httpStatus: 200,
                            body: {
                                jsonrpc: "2.0",
                                id,
                                result: {
                                    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
                                    structuredContent: data,
                                },
                            },
                        };
                    }
                    catch (toolErr) {
                        const message = toolErr instanceof Error ? toolErr.message : String(toolErr);
                        return {
                            httpStatus: 200,
                            body: {
                                jsonrpc: "2.0",
                                id,
                                result: {
                                    isError: true,
                                    content: [{ type: "text", text: message }],
                                },
                            },
                        };
                    }
                }
                default:
                    return {
                        httpStatus: 200,
                        body: {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32601, message: `Method not found: ${req.method}` },
                        },
                    };
            }
        }
        catch (err) {
            return {
                httpStatus: 200,
                body: {
                    jsonrpc: "2.0",
                    id,
                    error: {
                        code: -32000,
                        message: err instanceof Error ? err.message : String(err),
                    },
                },
            };
        }
    }
    async callTool(name, args, bearerToken) {
        const stepToken = (typeof args["stepToken"] === "string" && args["stepToken"].trim()) ||
            (bearerToken?.trim() ?? "");
        if (!stepToken) {
            throw new Error("Missing `stepToken` capability token.");
        }
        if (name === "board_get_task") {
            return this.control.getTaskForAgent(stepToken);
        }
        if (name === "board_report_status") {
            const status = typeof args["status"] === "string" ? args["status"] : "";
            if (!VALID_REPORT_STATUSES.has(status)) {
                throw new Error(`Invalid status "${status}". Expected one of: plan_ready, needs_you, ready_for_review, failed.`);
            }
            const summary = typeof args["summary"] === "string" ? args["summary"].trim() : "";
            if (!summary) {
                throw new Error("`summary` must be a non-empty string.");
            }
            const planMarkdown = typeof args["planMarkdown"] === "string" ? args["planMarkdown"] : undefined;
            if (status === "plan_ready" && (!planMarkdown || !planMarkdown.trim())) {
                throw new Error("`planMarkdown` is required when reporting `plan_ready`.");
            }
            const prUrl = typeof args["prUrl"] === "string" ? args["prUrl"].trim() : undefined;
            if (prUrl && !/^https?:\/\//i.test(prUrl)) {
                throw new Error("`prUrl` must be an http(s) URL.");
            }
            const idempotencyKey = typeof args["idempotencyKey"] === "string" && args["idempotencyKey"].trim()
                ? args["idempotencyKey"].trim()
                : `${status}:${summary}`;
            return this.control.reportStatusFromAgent({
                stepToken,
                status: status,
                summary,
                idempotencyKey,
                planMarkdown,
                prUrl,
            });
        }
        throw new Error(`Unknown tool: ${name}`);
    }
}
