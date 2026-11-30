import type * as acp from "@agentclientprotocol/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: sdk.query }));
import { claudeCodeAgent } from "@/vendors/foreignAgents/claudeCodeAgent.js";

async function open(client: Partial<acp.Client>) {
    const connection = await claudeCodeAgent.connect({ env: {} })("/work", {
        sessionUpdate: vi.fn(),
        requestPermission: vi.fn(),
        ...client,
    } as unknown as acp.Client);
    const { sessionId } = await connection.conn.newSession({ cwd: "/work", mcpServers: [] });
    const options = sdk.query.mock.lastCall![0].options;
    const hook = options.hooks.PreToolUse[0].hooks[0];
    return {
        options,
        sessionId,
        use: (tool_name: string, tool_input: unknown = {}) =>
            hook({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: "/work" }),
    };
}

describe("Claude's tools in an attended chat", () => {
    beforeEach(() => {
        sdk.query.mockReturnValue({
            supportedModels: async () => [],
            close: vi.fn(),
            async *[Symbol.asyncIterator]() {},
        });
    });

    it("never asks about Happy's own tools", async () => {
        const h = await open({});
        expect(h.options.allowedTools).toEqual(["mcp__happy"]);
        // Nothing else is allowed without asking.
        expect(h.options.allowedTools).not.toContain("Bash");
    });

    it("refuses a native tool the host refuses, before Claude's own decision", async () => {
        const extMethod = vi.fn().mockResolvedValue({ reason: "Read only repository." });
        const h = await open({ extMethod });
        expect(await h.use("Edit", { file_path: "/work/a" })).toEqual({
            hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: "Read only repository.",
            },
        });
        expect(extMethod).toHaveBeenCalledWith("happy/tool_refusal", {
            sessionId: h.sessionId,
            tool: "Edit",
            input: { file_path: "/work/a" },
            cwd: "/work",
        });
    });

    it("leaves the rest to the mode, never checks an MCP tool, and refuses when the host cannot answer", async () => {
        const extMethod = vi.fn().mockResolvedValue({});
        const h = await open({ extMethod });
        expect(await h.use("Edit")).toEqual({});
        expect(await h.use("mcp__happy__propose_change")).toEqual({});
        expect(extMethod).toHaveBeenCalledOnce();
        extMethod.mockRejectedValue(new Error("gone"));
        expect(await h.use("Write")).toMatchObject({
            hookSpecificOutput: { permissionDecision: "deny" },
        });
        // A client with no such rule is unchanged.
        expect(await (await open({})).use("Edit")).toEqual({});
    });
});
