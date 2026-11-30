/**
 * GHO-213 (Orkest docs/design/orkest-concerns-2026-11-29.md section 1) — a project session's agent knows what waits on
 * the person now, not what it said when it asked.
 *
 * Before a turn the Orkest module asks the dashboard's `pending` session tool: the same read the person's header, cards
 * and Decisions queue count from. The dashboard renders the text, and names in it any source it could not read. When the
 * text differs from the last one the agent was given, it gets one hidden system steer that replaces the earlier one. A
 * failed read is a steer too: silence would let the agent repeat an old claim.
 */
import type { OrkestSessionAnswer, OrkestSessionCall } from "./OrkestSessionClient.js";

export const PENDING_SEEN_KEY = "orkest.pending.seen";
const MAX_TEXT = 12_000;

export const PENDING_NOT_READ =
    "[Orkest] What waits on the person could not be read this turn. It replaces anything said about it earlier in this conversation. Do not say that anything is waiting, answered or finished, and do not say that nothing is; if the person asks, call list_requests first.";

/** An older dashboard has no such tool; a doc session has no cards of its own. */
const NONE = ["ORKEST_SESSION_UNKNOWN_TOOL", "ORKEST_SESSION_NOT_PROJECT"];

export interface PendingTurnDeps {
    readonly tool: (
        name: "pending",
        call: OrkestSessionCall,
        args: Record<string, unknown>,
    ) => Promise<OrkestSessionAnswer>;
    readonly call: OrkestSessionCall;
    /** The text the agent was given last. */
    readonly read: () => Promise<string | undefined>;
    readonly write: (text: string) => Promise<void>;
}

/** A cut list must not read as a whole one. */
const clip = (t: string) =>
    t.length > MAX_TEXT
        ? `${t.slice(0, MAX_TEXT)}\n- This list is cut here and not complete: call list_requests for the rest.`
        : t;

/** The block for this turn; null when there is none to give (an older dashboard, a doc session). */
export function pendingTextOf(answer: OrkestSessionAnswer | null): string | null {
    if (answer === null) return PENDING_NOT_READ;
    if (!answer.ok) return NONE.includes(answer.error) ? null : PENDING_NOT_READ;
    const text = ((answer.body ?? {}) as { text?: unknown }).text;
    return typeof text === "string" && text.trim() ? clip(text.trim()) : PENDING_NOT_READ;
}

/** One turn's check: the note to steer, or null when the agent already has it. Never blocks the turn. */
export async function pendingTurn(deps: PendingTurnDeps): Promise<string | null> {
    const answer = await deps.tool("pending", deps.call, {}).catch(() => null);
    const text = pendingTextOf(answer);
    if (text === null || text === (await deps.read())) return null;
    await deps.write(text);
    return text;
}
