import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { AgentProviders, withAgentDatabase } from "@slopus/happy-agent-base";
import {
    BaseProvider,
    BaseSession,
    type ProviderModality,
    type SessionCompaction,
    type SessionOptions,
    type SessionRunRequest,
    type SessionStream,
} from "@slopus/happy-providers";
import type { Context } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    startHappyAgentRuntime,
    type HappyAgentRuntime,
} from "../../sources/runtime/startHappyAgentRuntime.js";
import { afkDerivedId } from "../../sources/orkest/OrkestAfkModule.js";
import { textTurn, toolCallTurn } from "../support/fixtures.js";
import { containerFiles, fakeFather, RUN, type Cleanups } from "../support/orkestAfkContainer.js";
import type { ScriptedTurn } from "../support/ScriptedProvider.js";

// GHO-254 — helpers of a container run. On the Claude Code engine the run's own agent gets one `Agent` tool; each call
// starts a child agent in the same container on a tier lane, waits for it and returns its answer. The helper passes the
// same deny rules, shows in the run's chat and receipt, and never outlives the run.

const MODEL = "anthropic/afk-scripted";
/** Helpers that may run at once. */
const AFK_HELPER_LIMIT = 3;
/** A runtime start can take minutes on a machine that is compiling something else. */
const SLOW_MS = 240_000;
const SLOW_TEST_MS = 480_000;
const cleanups: Cleanups = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
}, 180_000);

/** One script per model, so helpers that run at the same time each read their own turns. */
class TieredProvider extends BaseProvider {
    static override readonly name = "tiered";
    static override readonly inputTypes: readonly ProviderModality[] = ["text"];
    static override readonly outputTypes: readonly ProviderModality[] = ["text"];
    readonly requests: Array<{ model: string; request: SessionRunRequest; tools: string[] }> = [];

    constructor(readonly scripts: Record<string, ScriptedTurn[]>) {
        super();
    }

    session(id: string, options: SessionOptions): Promise<BaseSession> {
        const { requests, scripts } = this;
        return Promise.resolve(
            new (class extends BaseSession {
                constructor() {
                    super(id);
                }
                run(ctx: Context, request: SessionRunRequest): SessionStream {
                    const model = request.model ?? "";
                    const configured = options.modelConfigurations?.[model];
                    requests.push({
                        model,
                        request,
                        tools: (configured?.tools ?? options.tools ?? []).map((tool) => tool.name),
                    });
                    const turn = scripts[model]?.shift() ?? textTurn("nothing scripted");
                    if (typeof turn === "function") return turn(ctx);
                    return (async function* () {
                        yield* turn;
                    })();
                }
                compact(): Promise<SessionCompaction> {
                    return Promise.reject(new Error("No scripted compaction result."));
                }
                destroy(): void {}
            })(),
        );
    }
}

async function happy(
    files: Awaited<ReturnType<typeof containerFiles>>,
    provider: TieredProvider,
    kind: "claude" | "codex" = "claude",
): Promise<HappyAgentRuntime> {
    vi.stubEnv("HOME", files.home);
    vi.stubEnv("ORKEST_AFK_RUN", undefined);
    const providers = new AgentProviders();
    providers.add("gateway", provider, kind);
    // Where the stray agent runs: an account whose agents do have a Write tool to be refused.
    providers.add("stray", provider, "claude");
    const runtime = await startHappyAgentRuntime({
        happyHome: join(files.home, ".happy"),
        environment: files.environment,
        inference: {
            providers,
            models: [
                {
                    id: MODEL,
                    providerId: "gateway",
                    name: "Scripted",
                    defaultEffort: "medium",
                    effortLevels: ["medium"],
                },
            ],
        },
    });
    cleanups.push(async () => {
        await runtime.modules.orkestAfk.close();
        await runtime.close();
    });
    return runtime;
}

/** Several tool calls in one response. */
function callsTurn(...calls: Array<[id: string, name: string, args: unknown]>): ScriptedTurn {
    const turns = calls.map(([id, name, args]) => toolCallTurn(id, name, JSON.stringify(args)));
    return [
        ...turns.flatMap((events) => events.filter((event) => event.type !== "done")),
        { type: "done", state: "tool_call", tokens: { input: 1, output: 1 } },
    ];
}

/** A response that streams nothing until the turn is aborted. */
function hangingTurn(aborted: () => void): ScriptedTurn {
    return (ctx: Context) =>
        (async function* () {
            yield { type: "text_start" as const };
            await new Promise<void>((resolve) => {
                if (ctx.lifetime?.aborted) resolve();
                else ctx.lifetime?.addEventListener("abort", () => resolve(), { once: true });
            });
            aborted();
            ctx.lifetime?.throwIfAborted();
        })();
}

async function json<T>(path: string): Promise<T> {
    await expect.poll(() => existsSync(path), { timeout: SLOW_MS }).toBe(true);
    return JSON.parse(await readFile(path, "utf8")) as T;
}

interface Receipt {
    summary: string;
    turns: number;
    toolCalls: Array<{ tool: string; decision: string; helper?: string }>;
    helpers: Array<{
        description: string;
        model: string;
        outcome: string;
        toolCalls: number;
        turns: number;
        seconds: number;
    }>;
}

describe("Orkest AFK helpers in a container run (GHO-254.1.1)", () => {
    it(
        "starts one helper per tier at the same time, under the run's own rules, and attributes them to the run",
        async () => {
            const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
            const father = await fakeFather(cleanups);
            const files = await containerFiles(cleanups, father.url, `gateway:${MODEL}`);
            const file = (name: string) => join(files.project, name);
            const provider = new TieredProvider({
                [MODEL]: [
                    callsTurn(
                        [
                            "h1",
                            "Agent",
                            { description: "Plan it", prompt: "P-HIGH", model: "tier-high" },
                        ],
                        // No model asked for: the middle tier.
                        ["h2", "Agent", { description: "Write it", prompt: "P-MED" }],
                        // Claude Code's own names mean the same lanes.
                        [
                            "h3",
                            "Agent",
                            { description: "List it", prompt: "P-LOW", model: "haiku" },
                        ],
                    ),
                    textTurn("Done with three helpers."),
                ],
                "tier-high": [
                    callsTurn(["w1", "Write", { file_path: file("high.txt"), content: "high" }]),
                    textTurn("HIGH-ANSWER"),
                ],
                "tier-med": [
                    callsTurn(
                        ["w2", "Write", { file_path: file("med.txt"), content: "med" }],
                        // The project's deny rule and the protected files bind a helper too.
                        ["w3", "Write", { file_path: file("private/secret.txt"), content: "no" }],
                        [
                            "w4",
                            "Write",
                            { file_path: file(".claude/settings.json"), content: "{}" },
                        ],
                    ),
                    textTurn("MED-ANSWER"),
                ],
                "tier-low": [textTurn("LOW-ANSWER")],
            });
            await happy(files, provider);

            const result = await json<{ outcome: string; head: string }>(
                join(files.out, "result.json"),
            );
            expect(result.outcome).toBe("proposed");
            await expect.poll(() => exit.mock.calls.length, { timeout: 10_000 }).toBeGreaterThan(0);

            // Each helper ran on its own lane and got only its own prompt.
            const first = (model: string) =>
                provider.requests.find((request) => request.model === model)!;
            for (const [model, prompt] of [
                ["tier-high", "P-HIGH"],
                ["tier-med", "P-MED"],
                ["tier-low", "P-LOW"],
            ] as const) {
                const context = JSON.stringify(first(model).request.context);
                expect(context).toContain(prompt);
                expect(context).not.toContain("Orkest work item PRB-7");
            }
            // The run reads every answer before it goes on.
            const own = provider.requests.filter((request) => request.model === MODEL);
            expect(own).toHaveLength(2);
            const answers = JSON.stringify(own[1]!.request.context);
            for (const answer of ["HIGH-ANSWER", "MED-ANSWER", "LOW-ANSWER"])
                expect(answers).toContain(answer);

            // A helper has the run's tools and nothing more: no Agent of its own.
            const runTools = new Set(first(MODEL).tools);
            expect(runTools.has("Agent")).toBe(true);
            for (const tier of ["tier-high", "tier-med", "tier-low"]) {
                expect(first(tier).tools).toContain("Write");
                expect(first(tier).tools).not.toContain("Agent");
                expect(first(tier).tools.filter((tool) => !runTools.has(tool))).toEqual([]);
            }

            // Same workspace, same rules.
            expect(files.git("show", "HEAD:high.txt")).toBe("high");
            expect(files.git("show", "HEAD:med.txt")).toBe("med");
            expect(existsSync(file("private/secret.txt"))).toBe(false);
            expect(await readFile(file(".claude/settings.json"), "utf8")).toContain("private");

            // The receipt and the run's chat say who did what.
            const receipt = await json<Receipt>(join(files.out, "receipt.json"));
            expect(receipt.summary).toBe("Done with three helpers.");
            expect(receipt.helpers).toHaveLength(3);
            expect(receipt.helpers).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        description: "Plan it",
                        model: "tier-high",
                        outcome: "finished",
                        toolCalls: 1,
                    }),
                    expect.objectContaining({
                        description: "Write it",
                        model: "tier-med",
                        outcome: "finished",
                        toolCalls: 3,
                    }),
                    expect.objectContaining({
                        description: "List it",
                        model: "tier-low",
                        outcome: "finished",
                        toolCalls: 0,
                    }),
                ]),
            );
            expect(
                receipt.toolCalls
                    .filter((call) => call.helper === "Write it")
                    .map((call) => call.decision)
                    .sort(),
            ).toEqual(["denied", "denied", "ran"]);
            expect(receipt.toolCalls.filter((call) => call.helper === undefined)).toHaveLength(3);
            const progress = father.progress();
            expect(progress).toContain("Helper started (tier-high): Plan it");
            expect(progress).toContain("Helper started (tier-low): List it");
            // GHO-258.3.2 — a helper's answer, before the line that says it finished; the run's own words after them all.
            for (const [description, answer] of [
                ["Plan it", "HIGH-ANSWER"],
                ["Write it", "MED-ANSWER"],
                ["List it", "LOW-ANSWER"],
            ] as const) {
                const says = progress.indexOf(`Helper says (${description}): ${answer}`);
                expect(says).toBeGreaterThan(-1);
                expect(
                    progress.findIndex(
                        (line) =>
                            line.startsWith("Helper finished (") &&
                            line.endsWith(`: ${description}`),
                    ),
                ).toBeGreaterThan(says);
            }
            expect(progress.at(-2)).toBe("Says: Done with three helpers.");
            expect(
                progress.some((line) => line.startsWith("Helper “Plan it” — Running: Write — ")),
            ).toBe(true);
            expect(
                progress.some((line) =>
                    /^Helper finished \(tier-med, 3 calls, \d+ s\): Write it$/.test(line),
                ),
            ).toBe(true);
        },
        SLOW_TEST_MS,
    );

    it(
        "ends live helpers with the run, and refuses more than the limit at once",
        async () => {
            vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
            const father = await fakeFather(cleanups);
            const files = await containerFiles(cleanups, father.url, `gateway:${MODEL}`);
            let aborted = 0;
            const calls = Array.from(
                { length: AFK_HELPER_LIMIT + 1 },
                (_, index): [string, string, unknown] => [
                    `h${String(index)}`,
                    "Agent",
                    { description: `Helper ${String(index)}`, prompt: "hang", model: "tier-low" },
                ],
            );
            const provider = new TieredProvider({
                [MODEL]: [callsTurn(...calls)],
                "tier-low": Array.from({ length: AFK_HELPER_LIMIT }, () =>
                    hangingTurn(() => {
                        aborted += 1;
                    }),
                ),
            });
            const runtime = await happy(files, provider);
            const low = () => provider.requests.filter((request) => request.model === "tier-low");
            await expect.poll(() => low().length, { timeout: SLOW_MS }).toBe(AFK_HELPER_LIMIT);

            // What a passed deadline and a stopped run both do: the run's own agent is aborted.
            await runtime.system.abort(
                withAgentDatabase(runtime.ctx, runtime.database),
                afkDerivedId("a", RUN),
            );

            const receipt = await json<Receipt>(join(files.out, "receipt.json"));
            // One call too many never became an agent, and the rest were ended with the run.
            expect(low()).toHaveLength(AFK_HELPER_LIMIT);
            await expect.poll(() => aborted, { timeout: 30_000 }).toBe(AFK_HELPER_LIMIT);
            expect(receipt.helpers.map((helper) => helper.outcome)).toEqual(
                Array.from({ length: AFK_HELPER_LIMIT }, () => "stopped"),
            );
        },
        SLOW_TEST_MS,
    );

    it(
        "a run on another engine gets no helpers, and an agent the run does not own runs nothing",
        async () => {
            vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
            const father = await fakeFather(cleanups);
            const files = await containerFiles(cleanups, father.url, `gateway:${MODEL}`);
            let release = (): void => undefined;
            const provider = new TieredProvider({
                [MODEL]: [
                    () =>
                        (async function* () {
                            await new Promise<void>((resolve) => {
                                release = resolve;
                            });
                            yield* textTurn("Done alone.") as never[];
                        })(),
                ],
                "anthropic/stray": [
                    callsTurn([
                        "s1",
                        "Write",
                        { file_path: join(files.project, "stray.txt"), content: "stray" },
                    ]),
                    textTurn("stray done"),
                ],
            });
            const runtime = await happy(files, provider, "codex");
            await expect.poll(() => provider.requests.length, { timeout: SLOW_MS }).toBe(1);
            expect(provider.requests[0]!.tools).not.toContain("Agent");

            const ctx = withAgentDatabase(runtime.ctx, runtime.database);
            const own = await runtime.system.config(ctx, afkDerivedId("a", RUN));
            const stray = await runtime.system.create(ctx, {
                environment: own!.environment!,
                ...(own!.modules === undefined ? {} : { modules: own!.modules }),
            });
            await runtime.system.send(
                ctx,
                stray.id,
                { role: "user", content: [{ type: "text", text: "go" }] },
                { provider: "stray", model: "anthropic/stray", permissionMode: "full_access" },
            );
            await expect
                .poll(
                    () =>
                        provider.requests.filter(({ model }) => model === "anthropic/stray").length,
                    { timeout: SLOW_MS },
                )
                .toBe(2);
            // The stray agent read why its call did not run.
            const strayCalls = provider.requests.filter(({ model }) => model === "anthropic/stray");
            expect(JSON.stringify(strayCalls[1]!.request.context)).toContain(
                "belongs to no Orkest run",
            );
            expect(existsSync(join(files.project, "stray.txt"))).toBe(false);
            release();
            const receipt = await json<Receipt>(join(files.out, "receipt.json"));
            expect(receipt.helpers).toEqual([]);
        },
        SLOW_TEST_MS,
    );
});
