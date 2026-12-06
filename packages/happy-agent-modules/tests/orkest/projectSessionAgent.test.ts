import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Context } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import {
    ORKEST_SESSION_TOOLS,
    type OrkestSessionAnswer,
    type OrkestSessionCall,
    type OrkestSessionClient,
} from "../../sources/orkest/impl/OrkestSessionClient.js";
import { sessionAgentOf } from "../../sources/orkest/impl/projectSessionAgent.js";
import {
    openProjectSession,
    type ProjectSessionState,
} from "../../sources/orkest/impl/projectSessionOpen.js";
import { projectSessionPreamble } from "../../sources/orkest/impl/projectSessionPreamble.js";
import { projectSessionTools } from "../../sources/orkest/impl/projectSessionTools.js";

// ORK-49 (Orkest D-66 § 5) — a chat with an agent: at open the session asks the dashboard's `agent` tool who it is,
// the instructions carry that text once, and the agent may only PROPOSE its notes (`propose_notes`, a person's card).

const ok = (body: unknown): OrkestSessionAnswer => ({ ok: true, status: 200, body });
const no = (status: number, error: string): OrkestSessionAnswer => ({ ok: false, status, error });
const PROJECT = "11111111-1111-4111-8111-111111111111";
const CALL = { session: "s", fence: 1, projectId: PROJECT } as unknown as OrkestSessionCall;
const AGENT = {
    key: "abogado",
    name: "Abogado de contratación",
    text: '<agent-brief>Cite every article.</agent-brief>\n<agent-notes rev="r1">Plazo: 3 días.</agent-notes>',
};

const dirs: string[] = [];
afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function tmp() {
    const d = await mkdtemp(join(tmpdir(), "orkest-agent-"));
    dirs.push(d);
    return d;
}

function client(reply: (name: string, args: Record<string, unknown>) => OrkestSessionAnswer) {
    const seen: { name: string; args: Record<string, unknown> }[] = [];
    const c = {
        tool: async (name: string, _call: OrkestSessionCall, args: Record<string, unknown>) => {
            seen.push({ name, args });
            return reply(name, args);
        },
    } as unknown as OrkestSessionClient;
    return { c, seen };
}

function state(taskPath: string, kind: "project" | "doc" = "project"): ProjectSessionState {
    return {
        scope: { kind, projectId: PROJECT, path: kind === "doc" ? "docs/A.md" : null },
        title: "Liego",
        permissionMode: "workspace_write",
        taskPath,
        repoPath: null,
        docs: null,
    };
}

describe("ORK-49 the agent a chat answers as", () => {
    it("reads an agent answer, and nothing from null, a refusal or an older dashboard", () => {
        expect(sessionAgentOf(ok({ agent: AGENT }))).toEqual(AGENT);
        expect(sessionAgentOf(ok({ agent: { key: "x", text: "t" } }))).toEqual({
            key: "x",
            name: "x",
            text: "t",
        });
        expect(sessionAgentOf(ok({ agent: null }))).toBeNull();
        expect(sessionAgentOf(ok({ agent: { key: "", text: "t" } }))).toBeNull();
        expect(sessionAgentOf(no(404, "ORKEST_SESSION_UNKNOWN_TOOL"))).toBeNull();
        expect(sessionAgentOf(null)).toBeNull();
    });

    it("asks agent at open, also for a project with no docs, and never for a doc session", async () => {
        const { c, seen } = client((name) =>
            name === "agent" ? ok({ agent: AGENT }) : no(404, "ORKEST_GIT_NO_REPO"),
        );
        const s = state(await tmp());
        expect(await openProjectSession(c, CALL, s)).toBeUndefined();
        expect(seen[0]).toEqual({ name: "agent", args: {} });
        expect(s.agent).toEqual(AGENT);
        expect(s.docs).toBeNull();

        const doc = client(() => no(404, "ORKEST_GIT_NO_REPO"));
        const d = state(await tmp(), "doc");
        await openProjectSession(doc.c, CALL, d);
        expect(doc.seen.map((x) => x.name)).not.toContain("agent");
        expect(d.agent).toBeUndefined();
    });

    it("an older dashboard (404) or a throw leaves an ordinary chat", async () => {
        const old = client(() => no(404, "ORKEST_SESSION_UNKNOWN_TOOL"));
        const s = state(await tmp());
        await openProjectSession(old.c, CALL, s);
        expect(s.agent).toBeUndefined();
        const broken = {
            tool: async (name: string) => {
                if (name === "agent") throw new Error("down");
                return no(404, "ORKEST_GIT_NO_REPO");
            },
        } as unknown as OrkestSessionClient;
        const t = state(await tmp());
        expect(await openProjectSession(broken, CALL, t)).toBeUndefined();
        expect(t.agent).toBeUndefined();
    });

    it("the instructions carry the agent's text once, and still never change settings", () => {
        const preamble = projectSessionPreamble({
            title: "Liego",
            scope: { kind: "project", projectId: PROJECT, path: null },
            permissionMode: "workspace_write",
            docs: 1,
            agent: AGENT,
            context: [
                {
                    path: "orkest/agents/abogado.md",
                    role: "project",
                    truncated: false,
                    text: AGENT.text,
                },
                { path: "AGENTS.md", role: "project", truncated: false, text: "repo rules" },
            ],
        });
        expect(preamble).toContain('the workspace agent "Abogado de contratación" (key abogado)');
        expect(preamble.split("Cite every article.").length).toBe(2);
        expect(preamble).not.toContain('<context-file path="orkest/agents/abogado.md"');
        expect(preamble).toContain('<context-file path="AGENTS.md"');
        expect(preamble).toContain(
            "You never approve, accept, merge, start runs or change settings",
        );

        const noDocs = projectSessionPreamble({
            title: "Liego",
            scope: { kind: "project", projectId: PROJECT, path: null },
            permissionMode: "workspace_write",
            docs: null,
            agent: AGENT,
        });
        expect(noDocs).toContain("Cite every article.");
        const plain = projectSessionPreamble({
            title: "Liego",
            scope: { kind: "project", projectId: PROJECT, path: null },
            permissionMode: "workspace_write",
            docs: 1,
            context: [
                { path: "orkest/agents/abogado.md", role: "project", truncated: false, text: "x" },
            ],
        });
        expect(plain).toContain('<context-file path="orkest/agents/abogado.md"');
    });
});

describe("ORK-49 propose_notes", () => {
    async function tools(c: OrkestSessionClient, permissionMode = "workspace_write") {
        const taskPath = await tmp();
        return projectSessionTools({
            client: c,
            call: () => CALL,
            taskPath,
            taskId: "task-1",
            agentHome: join(taskPath, "no-home"),
            agentId: "agent-1",
            permissionMode,
            model: () => "m",
            turn: async () => "t1",
            scopeKind: "project",
        } as never);
    }
    const run = async (
        ts: readonly { name: string }[],
        name: string,
        args: Record<string, unknown>,
    ) =>
        (await (
            ts.find((t) => t.name === name)! as unknown as {
                execute: (ctx: Context, a: Record<string, unknown>, call: never) => Promise<string>;
            }
        ).execute({} as Context, args, {} as never)) as string;

    it("is a seam tool, and its answer is the person's card that it cannot answer", async () => {
        expect(ORKEST_SESSION_TOOLS).toContain("agent");
        expect(ORKEST_SESSION_TOOLS).toContain("propose_notes");
        const { c, seen } = client((name) =>
            name === "propose_notes"
                ? ok({
                      state: "held",
                      request: "q1",
                      sentence: "Abogado de contratación wants to change its notes, because taught",
                  })
                : ok({ agent: AGENT }),
        );
        const ts = await tools(c);
        const args = {
            text: "Plazo: 3 días hábiles (Decreto 1082, art. 2.2.1.1.2.1.4).",
            why: "the person taught it",
            base: "r1",
        };
        const answer = await run(ts, "propose_notes", args);
        expect(seen.at(-1)).toEqual({ name: "propose_notes", args });
        expect(answer).toContain(
            'Asked the person: "Abogado de contratación wants to change its notes',
        );
        expect(answer).toContain("you cannot answer it");
        expect(await run(ts, "agent", {})).toContain("Cite every article.");
    });

    it("says each refusal in words, and a read-only chat cannot propose", async () => {
        for (const [error, words] of [
            ["ORKEST_AGENT_NOTES_TOO_LARGE", "over 8192 bytes"],
            ["ORKEST_AGENT_NOTES_STALE", "Call the agent tool"],
            ["ORKEST_AGENT_NOTES_UNCHANGED", "same text"],
            ["ORKEST_SESSION_NOT_AN_AGENT_CHAT", "not with an agent"],
        ] as const) {
            const { c } = client(() => no(error === "ORKEST_AGENT_NOTES_STALE" ? 409 : 400, error));
            expect(
                await run(await tools(c), "propose_notes", { text: "t", why: "w", base: "r" }),
            ).toContain(words);
        }
        const { c, seen } = client(() => ok({}));
        expect(
            await run(await tools(c, "read_only"), "propose_notes", {
                text: "t",
                why: "w",
                base: "r",
            }),
        ).toContain("read only");
        expect(seen).toEqual([]);
    });
});
