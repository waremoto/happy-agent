import { Type, type Static } from "@sinclair/typebox";
import { defineAgentTool, type AnyAgentTool } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";

/**
 * GHO-254 — helpers of an unattended container run. The run's own agent gets one `Agent` tool; a helper is a child
 * agent in the same container that works on one task and hands back its answer. The tool carries Claude Code's name
 * because the runs that use it are on the Claude Code engine, whose own sub-agents are switched off: those would call
 * tools under no identity Happy knows, so no deny rule, receipt or progress line could tell whose call it was.
 */

/** Helpers one run may have working at the same time. */
export const AFK_HELPER_LIMIT = 3;
/** How much of a helper's answer reaches the run. */
export const AFK_HELPER_ANSWER_LIMIT = 40_000;

export type AfkHelperTier = "tier-high" | "tier-med" | "tier-low";

/** Claude Code's own model names, which a model trained on its Agent tool reaches for, mean the same lanes. */
const TIER_OF_ALIAS: Readonly<Record<string, AfkHelperTier>> = {
    opus: "tier-high",
    sonnet: "tier-med",
    haiku: "tier-low",
};

/** The lane a call asked for; the middle one when it asked for none. */
export function afkHelperTier(model: string | undefined): AfkHelperTier {
    if (model === undefined) return "tier-med";
    return TIER_OF_ALIAS[model] ?? (model as AfkHelperTier);
}

// Other properties are let through and ignored: a model that also sends Claude Code's `subagent_type` or
// `run_in_background` still gets its helper.
const helperInputSchema = Type.Object({
    description: Type.String({
        minLength: 1,
        maxLength: 200,
        description: "What the helper does, in three to eight words. People read it in the chat.",
    }),
    prompt: Type.String({
        minLength: 1,
        maxLength: 100_000,
        description: "The whole task. The helper sees nothing of your conversation.",
    }),
    model: Type.Optional(
        Type.Union(
            [
                Type.Literal("tier-high"),
                Type.Literal("tier-med"),
                Type.Literal("tier-low"),
                Type.Literal("opus"),
                Type.Literal("sonnet"),
                Type.Literal("haiku"),
            ],
            {
                description:
                    "The model lane: tier-high (hard design, debugging, review), tier-med (ordinary work, the default) or tier-low (simple, mechanical work). opus, sonnet and haiku mean the same three lanes.",
            },
        ),
    ),
});
export type AfkHelperInput = Static<typeof helperInputSchema>;

/** One helper as its run keeps it. */
export interface AfkHelper {
    readonly agentId: string;
    readonly description: string;
    readonly model: AfkHelperTier;
    readonly startedAt: number;
    endedAt?: number;
    /** Absent while it works. */
    outcome?: "finished" | "failed" | "stopped";
    toolCalls: number;
    turns: number;
    text: string;
    lastText: string;
    /** GHO-258 — the text block being written, from its beginning, and the last finished one, as the chat shows it. */
    words: string;
    lastWords: string;
    /** Ends the wait of the call that started it, with the failure when there was one. */
    settle: (error: string | undefined) => void;
}

export function afkHelperSeconds(helper: AfkHelper): number {
    return Math.round(((helper.endedAt ?? Date.now()) - helper.startedAt) / 1_000);
}

/** What the run's receipt keeps about one helper. */
export function afkHelperReceipt(helper: AfkHelper): Record<string, unknown> {
    return {
        description: helper.description,
        model: helper.model,
        outcome: helper.outcome ?? "stopped",
        toolCalls: helper.toolCalls,
        turns: helper.turns,
        seconds: afkHelperSeconds(helper),
    };
}

/** The helper's first message: where it stands, then its task. */
export function afkHelperPrompt(workItem: string, prompt: string): string {
    return [
        `You are a helper in an unattended Orkest run of ${workItem}. The run's main agent started you for the one task below and waits for your answer. You work in the same project folder as that agent and perhaps other helpers, at the same time, so change only what your task covers. The project's rules bind you as they bind the run: an action they refuse must not be retried or worked around. Nobody can answer questions; when something is unclear, choose the sensible reading and say so.`,
        "Your last message is your answer, and the only thing the main agent sees of your work: say what you found or changed, name the files, and say what is unfinished. Before you finish, wait for anything you started in the background; it is stopped when you finish.",
        `Your task:\n\n${prompt}`,
    ].join("\n\n");
}

/** The `Agent` tool of a container run's own agent. */
export function afkHelperTool(
    run: (ctx: Context, input: AfkHelperInput, callId: string) => Promise<string>,
): AnyAgentTool {
    return defineAgentTool({
        name: "Agent",
        description: [
            "Start a helper: another agent that works on one task in this same project folder and returns its final message to you as this call's result.",
            "",
            "- The call waits until the helper is done. To have helpers work at the same time, make several Agent calls in one response.",
            `- At most ${String(AFK_HELPER_LIMIT)} helpers work at once; a call beyond that is refused and can be made again later.`,
            "- A helper starts with no knowledge of this conversation. Put the goal, the files, the constraints and what to report back in the prompt.",
            "- Helpers share your folder and your limits: the same tools, rules, budget and time. Give helpers that run together separate files, and check their work before you rely on it.",
            "- A helper cannot start helpers of its own.",
            "- Pick the cheapest lane that can do the task well. Do small things yourself.",
        ].join("\n"),
        parameters: helperInputSchema,
        returnType: Type.Object({ answer: Type.String() }),
        shouldReviewInAutoMode: () => false,
        execute: async (ctx, input, call) => ({ answer: await run(ctx, input, call.id) }),
        toLLM: ({ answer }) => [{ type: "text", text: answer }],
    });
}
