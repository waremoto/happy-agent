/**
 * ORK-49 (Orkest D-66 § 5, Dashboard docs/orkest/orkest-agent-chat.imp.md) — a chat with an agent.
 *
 * A person may start a project chat with one of the workspace's agents. At open the session asks the dashboard's
 * `agent` session tool who it is: the dashboard answers the agent's text (its brief, its notes with their rev and
 * budget, a short view of its record, and how to teach it), built on the server from the workspace settings, or
 * `{ agent: null }` for an ordinary chat. An older dashboard answers 404, and the chat is an ordinary one.
 *
 * The text goes into the instructions right after who the session is. The agent may only PROPOSE a change to its
 * notes (`propose_notes`): a person approves it on a card, and nothing in this runtime writes settings.
 */
import type { OrkestSessionAnswer } from "./OrkestSessionClient.js";

export interface SessionAgent {
    readonly key: string;
    readonly name: string;
    readonly text: string;
}

/** Where the dashboard puts the agent's text in the context set; the instructions carry it once, as their own section. */
export const AGENT_CONTEXT_PREFIX = "orkest/agents/";

/** The agent in an `agent` answer; null for an ordinary chat, a refusal or an older dashboard. */
export function sessionAgentOf(
    answer: OrkestSessionAnswer | null | undefined,
): SessionAgent | null {
    if (!answer?.ok) return null;
    const agent = ((answer.body ?? {}) as { agent?: unknown }).agent;
    if (agent === null || typeof agent !== "object") return null;
    const a = agent as Record<string, unknown>;
    if (typeof a.key !== "string" || typeof a.text !== "string" || a.key === "" || a.text === "")
        return null;
    return {
        key: a.key,
        name: typeof a.name === "string" && a.name !== "" ? a.name : a.key,
        text: a.text,
    };
}

/** The instructions' agent section: the dashboard's text, as it built it. */
export function agentSection(agent: SessionAgent): string {
    return [
        `In this chat you answer as the workspace agent "${agent.name}" (key ${agent.key}). What follows is who you are, as Orkest keeps it; call the agent tool to read it again after your notes change.`,
        agent.text,
    ].join("\n\n");
}
