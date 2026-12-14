import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { inject } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";

// An Orkest run as its `orkest-runner` container sees it (GHO-242): Father's publish-only lane, the project clone, the
// run file and the run-scoped token. Shared by the single-run and the helper tests.

export const RUN = "0195f3a0-0000-7000-8000-000000000242";
export const RUN_TOKEN = "okr_single-run-token";

export type Cleanups = Array<() => Promise<void> | void>;

interface Call {
    method: string;
    path: string;
    token: string | undefined;
    body: unknown;
}

/** Father as the container sees it: it records every call and accepts a publish only. */
export async function fakeFather(
    cleanups: Cleanups,
    /** How long a line takes to be taken, to show that a later one waits for it. */
    delayMs: (line: string) => number = () => 0,
) {
    const calls: Call[] = [];
    const server: Server = createServer(async (request, response) => {
        let text = "";
        for await (const chunk of request) text += chunk;
        const token = request.headers["x-orkest-worker-token"];
        const path = new URL(request.url ?? "/", "http://father").pathname;
        const line = (JSON.parse(text || "null") as { payload?: { text?: string } } | null)?.payload
            ?.text;
        const delay = delayMs(line ?? "");
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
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
export async function containerFiles(
    cleanups: Cleanups,
    fatherUrl: string,
    model: string,
    run: Record<string, unknown> = {},
) {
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
                ...run,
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
        ORKEST_AFK_MODEL: model,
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
