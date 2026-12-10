import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import {
    OrkestAfkClient,
    afkRunSchema,
    type AfkApproval,
    type AfkApprovalRequest,
    type AfkCompletion,
    type AfkRun,
    type OrkestAfkEndpoint,
} from "./OrkestAfkClient.js";
import type { AgencyAnswer } from "./OrkestAgencyClient.js";

const runFileSchema = Type.Object({ run: afkRunSchema });

/** What the container leaves for its launcher in `out/result.json`. */
export interface OrkestAfkSingleRunResult {
    readonly runId: string;
    readonly outcome: string;
    readonly reason: string | null;
    readonly base: string | null;
    readonly head: string | null;
}

/**
 * GHO-242 (Orkest D-86) — the AFK lane of a worker inside an `orkest-runner` container. The launcher outside holds the
 * run's lease and wrote `run.json` with the run and its fence; this client answers the feed, acknowledgement, claim,
 * bounded attempt and heartbeat from that file, so the container never polls or claims. Progress still reaches Father,
 * with the run-scoped token, which may publish on this run and nothing else. The receipt and the completion stay in the
 * container (`out/receipt.json`, `out/result.json`) for the launcher to sign and report. Nothing is ever asked.
 */
export class OrkestAfkSingleRunClient extends OrkestAfkClient {
    readonly #run: AfkRun;
    readonly #out: string;
    #given = false;

    private constructor(endpoint: OrkestAfkEndpoint, run: AfkRun, out: string) {
        super(endpoint);
        this.#run = run;
        this.#out = out;
    }

    /** The run file's run, or an error that keeps the lane off: a bad file never falls back to polling. */
    static async load(
        endpoint: OrkestAfkEndpoint,
        runFile: string,
    ): Promise<OrkestAfkSingleRunClient> {
        const parsed: unknown = JSON.parse(await readFile(runFile, "utf8"));
        if (!Value.Check(runFileSchema, parsed))
            throw new Error("ORKEST_AFK_SINGLE_RUN is not a run file.");
        return new OrkestAfkSingleRunClient(endpoint, parsed.run, join(dirname(runFile), "out"));
    }

    get run(): AfkRun {
        return this.#run;
    }

    get outDir(): string {
        return this.#out;
    }

    override async pending(): Promise<AfkRun[]> {
        if (this.#given) return [];
        this.#given = true;
        return [this.#run];
    }

    override async active(): Promise<AfkRun[]> {
        return [];
    }

    override async acquireAttempt(): Promise<{ started: boolean; deadlineAt: string | null }> {
        return { started: true, deadlineAt: this.#run.deadlineAt ?? null };
    }

    override async acknowledge(): Promise<AgencyAnswer> {
        return { ok: true, final: false };
    }

    override async claim(): Promise<{ fence: number } | undefined> {
        return { fence: this.#run.fence };
    }

    override async heartbeat(): Promise<AgencyAnswer> {
        return { ok: true, final: false };
    }

    override async receipt(
        _runId: string,
        _fence: number,
        receipt: unknown,
    ): Promise<AgencyAnswer> {
        await mkdir(this.#out, { recursive: true });
        await writeFile(join(this.#out, "receipt.json"), JSON.stringify(receipt, null, 2));
        return { ok: true, final: false };
    }

    /** Never reached: a container run asks nobody. Answering "gone" ends the call rather than waiting. */
    override async requestApproval(
        _runId: string,
        _fence: number,
        _request: AfkApprovalRequest,
    ): Promise<AfkApproval | undefined> {
        return undefined;
    }

    override async approval(): Promise<AfkApproval | undefined> {
        return undefined;
    }

    /** Recorded by the module, with the clone's base and head, through {@link writeResult}. */
    override async complete(
        _runId: string,
        _fence: number,
        completion: AfkCompletion,
    ): Promise<AgencyAnswer> {
        this.completion = completion;
        return { ok: true, final: false };
    }

    completion: AfkCompletion | undefined;

    async writeResult(result: OrkestAfkSingleRunResult): Promise<void> {
        await mkdir(this.#out, { recursive: true });
        await writeFile(join(this.#out, "result.json"), JSON.stringify(result, null, 2));
    }
}
