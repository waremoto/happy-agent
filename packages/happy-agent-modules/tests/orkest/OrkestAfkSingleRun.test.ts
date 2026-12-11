import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AgentProviders } from "@slopus/happy-agent-base";
import { afterEach, describe, expect, inject, it, vi } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";
import {
    startHappyAgentRuntime,
    type HappyAgentRuntime,
} from "../../sources/runtime/startHappyAgentRuntime.js";
import { textTurn, toolCallTurn } from "../support/fixtures.js";
import { ScriptedProvider, type ScriptedTurn } from "../support/ScriptedProvider.js";

// GHO-242 (Orkest D-86) — single-run mode: the worker inside an `orkest-runner` container. The launcher outside holds the
// run's lease; the container gets the run in `run.json`, a run-scoped token and the project clone. It never polls,
// claims or asks; the project's deny rules and protected files still refuse; leftover work is committed; the result is
// written next to the run file and the process ends.

const RUN = "0195f3a0-0000-7000-8000-000000000242";
const RUN_TOKEN = "okr_single-run-token";
const MODEL = "anthropic/afk-scripted";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
}, 180_000);

interface Call {
    method: string;
    path: string;
    token: string | undefined;
    body: unknown;
}

/** Father as the container sees it: it records every call and accepts a publish only. */
async function fakeFather() {
    const calls: Call[] = [];
    const server: Server = createServer(async (request, response) => {
        let text = "";
        for await (const chunk of request) text += chunk;
        const token = request.headers["x-orkest-worker-token"];
        const path = new URL(request.url ?? "/", "http://father").pathname;
        calls.push({
            method: request.method ?? "",
            path,
            token: typeof token === "string" ? token : undefined,
            body: text.length === 0 ? null : JSON.parse(text),
        });
        const allowed =
            request.method === "POST" &&
            path === `/internal/agency/runs/${RUN}/publish` &&
            token === RUN_TOKEN;
        response.writeHead(allowed ? 200 : 403, { "content-type": "application/json" });
        response.end(
            allowed
                ? JSON.stringify({ status: "Ok" })
                : JSON.stringify({ error: "run_token_scope" }),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return {
        url: `http://127.0.0.1:${address.port}`,
        calls,
        progress: () =>
            calls
                .filter((call) => call.path.endsWith("/publish"))
                .map((call) => (call.body as { payload: { text: string } }).payload.text),
    };
}

/** The container's file system: the project clone, its trusted map, the run file and the token. */
async function containerFiles(fatherUrl: string) {
    const root = await mkdtemp(join(tmpdir(), "orkest-single-run-"));
    cleanups.push(
        async () =>
            await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined),
    );
    const work = join(root, "work");
    const project = join(work, "project");
    await mkdir(join(project, ".claude"), { recursive: true });
    await writeFile(
        join(project, ".claude", "settings.json"),
        JSON.stringify({ permissions: { allow: [], deny: ["Write(private/**)"] } }),
    );
    await writeFile(join(project, "README.md"), "probe\n");
    const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: project, stdio: "pipe" }).toString().trim();
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("add", ".");
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");

    const orkest = join(root, "orkest");
    await mkdir(orkest, { recursive: true });
    const projectsFile = join(orkest, "afk-projects.json");
    await writeFile(
        projectsFile,
        JSON.stringify({
            tenant: "t-probe",
            writableRoot: work,
            projects: { "p-probe": { path: project, policyRevision: base } },
        }),
    );
    const runFile = join(orkest, "run.json");
    await writeFile(
        runFile,
        JSON.stringify({
            run: {
                runId: RUN,
                state: "running",
                title: "PRB-7: Say hello",
                brief: "Create hello.txt containing hello.",
                workLabel: "PRB-7",
                projectId: "p-probe",
                stopRequestedAt: null,
                intentId: "0195f3a0-0000-7000-8000-0000000002aa",
                ownerJobRef: null,
                fence: 3,
            },
        }),
    );
    const tokenFile = join(orkest, "run.token");
    await writeFile(tokenFile, `${RUN_TOKEN}\n`);
    // Happy keeps its database open until the process ends on Windows: its home lives in the fixture root.
    const home = await mkdtemp(join(inject("orkestFixtureRoot"), "single-"));
    await mkdir(home, { recursive: true });
    const environment = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ORKEST_AFK_URL: fatherUrl,
        ORKEST_AFK_WORKER_TOKEN_FILE: tokenFile,
        ORKEST_AFK_WORKER_ID: "place-docker:test",
        ORKEST_AFK_MODEL: `scripted:${MODEL}`,
        ORKEST_AFK_TENANT: "t-probe",
        ORKEST_AFK_PROJECTS_FILE: projectsFile,
        ORKEST_AFK_SINGLE_RUN: runFile,
    };
    const configPath = (await ConfigModule.load(join(home, ".happy"), { environment }))
        .configuration.paths.globalConfigPath;
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, "[features]\nattended_only = true\n");
    return { root, project, base, out: join(orkest, "out"), home, environment, git };
}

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
        const father = await fakeFather();
        const files = await containerFiles(father.url);
        const runtime = await singleRunHappy(files, [
            // No allow rule names it: on the host this would ask a person; in the container it runs.
            write(join(files.project, "hello.txt"), "hello", "callw1"),
            // The project's deny rule still refuses, and so does a protected control file.
            write(join(files.project, "private", "secret.txt"), "no", "callw2"),
            write(join(files.project, ".claude", "settings.json"), "{}", "callw3"),
            textTurn("Done: hello.txt holds hello."),
        ]);

        await expect
            .poll(() => existsSync(join(files.out, "result.json")), { timeout: 60_000 })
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
    }, 120_000);

    it("single run: an unreadable run file turns the lane off instead of polling Father", async () => {
        const father = await fakeFather();
        const files = await containerFiles(father.url);
        await rm(join(files.root, "orkest", "run.json"));
        const runtime = await singleRunHappy(files, [textTurn("never")]);
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        expect(runtime.modules.orkestAfk.status.state).toBe("refused");
        expect(father.calls).toHaveLength(0);
    }, 60_000);
});
