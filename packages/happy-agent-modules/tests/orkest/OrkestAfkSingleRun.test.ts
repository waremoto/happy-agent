import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { AgentProviders } from "@slopus/happy-agent-base";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    startHappyAgentRuntime,
    type HappyAgentRuntime,
} from "../../sources/runtime/startHappyAgentRuntime.js";
import { textTurn, toolCallTurn } from "../support/fixtures.js";
import {
    containerFiles,
    fakeFather,
    RUN,
    RUN_TOKEN,
    type Cleanups,
} from "../support/orkestAfkContainer.js";
import { ScriptedProvider, type ScriptedTurn } from "../support/ScriptedProvider.js";

// GHO-242 (Orkest D-86) — single-run mode: the worker inside an `orkest-runner` container. The launcher outside holds the
// run's lease; the container gets the run in `run.json`, a run-scoped token and the project clone. It never polls,
// claims or asks; the project's deny rules and protected files still refuse; leftover work is committed; the result is
// written next to the run file and the process ends.

const MODEL = "anthropic/afk-scripted";
const cleanups: Cleanups = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
}, 180_000);

async function singleRunHappy(
    files: Awaited<ReturnType<typeof containerFiles>>,
    turns: ScriptedTurn[],
): Promise<HappyAgentRuntime> {
    vi.stubEnv("HOME", files.home);
    vi.stubEnv("ORKEST_AFK_RUN", undefined);
    const providers = new AgentProviders();
    providers.add("scripted", new ScriptedProvider(turns), "gym");
    const runtime = await startHappyAgentRuntime({
        happyHome: join(files.home, ".happy"),
        environment: files.environment,
        inference: {
            providers,
            models: [
                {
                    id: MODEL,
                    providerId: "scripted",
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

function write(path: string, content: string, callId: string): ScriptedTurn {
    return toolCallTurn(callId, "Write", JSON.stringify({ file_path: path, content }));
}

describe("Orkest AFK single run in a container (GHO-242.2.2, D-86)", () => {
    it("single run: works run.json with no claim loop and no asks, keeps deny rules, commits leftovers and exits", async () => {
        const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
        const father = await fakeFather(cleanups);
        const files = await containerFiles(cleanups, father.url, `scripted:${MODEL}`);
        const runtime = await singleRunHappy(files, [
            // No allow rule names it: on the host this would ask a person; in the container it runs.
            write(join(files.project, "hello.txt"), "hello", "callw1"),
            // The project's deny rule still refuses, and so does a protected control file.
            write(join(files.project, "private", "secret.txt"), "no", "callw2"),
            write(join(files.project, ".claude", "settings.json"), "{}", "callw3"),
            textTurn("Done: hello.txt holds hello."),
        ]);

        await expect
            .poll(() => existsSync(join(files.out, "result.json")), { timeout: 240_000 })
            .toBe(true);
        const result = JSON.parse(await readFile(join(files.out, "result.json"), "utf8")) as {
            runId: string;
            outcome: string;
            base: string;
            head: string;
        };
        expect(result).toMatchObject({ runId: RUN, outcome: "proposed", base: files.base });
        expect(result.head).not.toBe(files.base);
        await expect.poll(() => exit.mock.calls.length, { timeout: 10_000 }).toBeGreaterThan(0);
        expect(exit).toHaveBeenCalledWith(0);

        // The work landed as a commit on the clone; refused writes did not happen.
        expect(files.git("rev-parse", "HEAD")).toBe(result.head);
        expect(files.git("status", "--porcelain")).toBe("");
        expect(files.git("show", "HEAD:hello.txt")).toBe("hello");
        expect(existsSync(join(files.project, "private", "secret.txt"))).toBe(false);
        expect(
            JSON.parse(await readFile(join(files.project, ".claude", "settings.json"), "utf8")),
        ).toMatchObject({
            permissions: { deny: ["Write(private/**)"] },
        });

        // Father saw progress with the run token and nothing else: no feed, claim, ask, artifact or completion.
        expect(father.calls.length).toBeGreaterThan(0);
        for (const call of father.calls) {
            expect(`${call.method} ${call.path}`).toBe(`POST /internal/agency/runs/${RUN}/publish`);
            expect(call.token).toBe(RUN_TOKEN);
            expect((call.body as { fence: number }).fence).toBe(3);
        }
        expect(father.progress()).toContain("Started");
        // Every call that ran says what it ran, however close together.
        expect(
            father.progress().filter((line) => line.startsWith("Running: Write — ")),
        ).toHaveLength(1);

        // The receipt stays in the container for the launcher to sign.
        const receipt = JSON.parse(await readFile(join(files.out, "receipt.json"), "utf8")) as {
            toolCalls: Array<{ tool: string; decision: string }>;
            placement: string;
        };
        expect(receipt.placement).toBe("container");
        expect(receipt.toolCalls.map((call) => call.decision)).toEqual(["ran", "denied", "denied"]);
        expect(runtime.modules.orkestAfk.status.state).toBe("running");
    }, 300_000);

    it("single run: an unreadable run file turns the lane off instead of polling Father", async () => {
        const father = await fakeFather(cleanups);
        const files = await containerFiles(cleanups, father.url, `scripted:${MODEL}`);
        await rm(join(files.root, "orkest", "run.json"));
        const runtime = await singleRunHappy(files, [textTurn("never")]);
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        expect(runtime.modules.orkestAfk.status.state).toBe("refused");
        expect(father.calls).toHaveLength(0);
    }, 60_000);
});
