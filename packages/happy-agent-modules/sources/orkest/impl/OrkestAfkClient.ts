import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import type { AgencyAnswer } from "./OrkestAgencyClient.js";

/**
 * Where the unattended (AFK) lane of Father's agency API lives and who this worker is. Only this
 * worker's own Orkest token travels: Father's gate lets it through on the owner lane alone, so the
 * worker never holds Father's service token and cannot reach a person's routes (GHO-189).
 */
export interface OrkestAfkEndpoint {
    readonly url: string;
    readonly workerToken: string;
    readonly workerId: string;
    /** Worker-local tenant identity matched against the trusted project map. */
    readonly tenant?: string;
    /** Path to the operator-owned project ID to repository mapping. */
    readonly projectsFile?: string;
    /** `ORKEST_AFK_MODEL` as written: `<providerId>:<modelId>`, or a model id the catalog knows. */
    readonly model: string;
    /** Optional root for per-run work directories. */
    readonly workRoot?: string;
    /** Optional repository; each run then works in its own `git worktree` of it. */
    readonly repo?: string;
    /**
     * GHO-242 (D-86) — `ORKEST_AFK_SINGLE_RUN`: the run file of a container place. The worker then works that one run
     * with the launcher's lease and a run-scoped token, asks nobody, and exits when it ends.
     */
    readonly singleRun?: string;
}

const nullableString = Type.Union([Type.String(), Type.Null()]);

/** One unattended run as Father's `/internal/agency/afk/*` feeds describe it (camelCase). */
export const afkRunSchema = Type.Object({
    runId: Type.String({ minLength: 1, maxLength: 64 }),
    state: Type.String(),
    title: Type.String({ minLength: 1, maxLength: 300 }),
    brief: Type.String({ maxLength: 20_000 }),
    workLabel: Type.String(),
    /** Server-derived project identity. Missing only on runs admitted before project binding. */
    projectId: Type.Optional(nullableString),
    stopRequestedAt: nullableString,
    intentId: nullableString,
    ownerJobRef: nullableString,
    fence: Type.Number(),
    wallSeconds: Type.Optional(
        Type.Union([Type.Integer({ minimum: 1, maximum: 900 }), Type.Null()]),
    ),
    maxAttempts: Type.Optional(Type.Union([Type.Literal(1), Type.Null()])),
    attemptStartedAt: Type.Optional(nullableString),
    deadlineAt: Type.Optional(nullableString),
});
export type AfkRun = Static<typeof afkRunSchema>;

const leaseSchema = Type.Object({ status: Type.String(), fenceToken: Type.Number() });

export const afkApprovalSchema = Type.Object({
    key: Type.String(),
    tool: Type.String(),
    state: Type.Union([
        Type.Literal("pending"),
        Type.Literal("approved"),
        Type.Literal("denied"),
        Type.Literal("cancelled"),
    ]),
    answeredBy: Type.Optional(nullableString),
    approvalId: Type.Optional(Type.String()),
    answeredAt: Type.Optional(nullableString),
});
export type AfkApproval = Static<typeof afkApprovalSchema>;

/** What a worker asks a person about one gated call. */
export interface AfkApprovalRequest {
    readonly key: string;
    readonly tool: string;
    readonly summary: string;
    readonly reason: string;
    readonly inputSha256: string;
    readonly inputPreview: string;
    /** GHO-240 — "placement" for a host run's start card; absent for a gated call. */
    readonly kind?: "tool" | "placement";
    /** GHO-240 — the start card's content, a JSON object. */
    readonly detail?: Record<string, unknown>;
}

/** How a run ends, in the shape Father's complete endpoint takes. */
export type AfkCompletion =
    | { readonly kind: "proposed" }
    | {
          readonly kind: "declined";
          readonly reason: "approval_denied" | "stopped_by_person" | "start_declined";
      }
    | { readonly kind: "failed"; readonly reason: string };

/** The longest progress line; Father stores no more (GHO-258). */
export const AFK_PROGRESS_LIMIT = 4_000;

/**
 * The owner side of Father's AFK lane. Every response is validated; anything unexpected is an
 * error, so the owner loop retries rather than acting on it. Nothing here logs a token or a body.
 */
export class OrkestAfkClient {
    readonly #endpoint: OrkestAfkEndpoint;

    constructor(endpoint: OrkestAfkEndpoint) {
        this.#endpoint = endpoint;
    }

    async pending(): Promise<AfkRun[]> {
        return runs(await this.#call("GET", "/internal/agency/afk/pending?bounded=true"));
    }

    /** Runs held by this worker: acknowledged intent, dispatched or running. */
    async active(): Promise<AfkRun[]> {
        return runs(await this.#call("GET", "/internal/agency/afk/active?bounded=true"));
    }

    async acquireAttempt(
        runId: string,
        fence: number,
    ): Promise<{ started: boolean; deadlineAt: string | null }> {
        const response = await this.#call("POST", `/internal/agency/afk/${enc(runId)}/attempt`, {
            fence,
        });
        const schema = Type.Object({ started: Type.Boolean(), deadlineAt: nullableString });
        if (response.status !== 200 || !Value.Check(schema, response.body)) {
            throw new Error(`Orkest bounded attempt answered ${response.status}.`);
        }
        return response.body;
    }

    async acknowledge(intentId: string, ownerJobRef: string): Promise<AgencyAnswer> {
        return answer(
            await this.#call("POST", `/internal/agency/intents/${enc(intentId)}/ack`, {
                ownerJobRef,
            }),
        );
    }

    async claim(runId: string, leaseSeconds: number): Promise<{ fence: number } | undefined> {
        const response = await this.#call("POST", `/internal/agency/runs/${enc(runId)}/claim`, {
            workerId: this.#endpoint.workerId,
            leaseSeconds,
        });
        if (response.status === 409) return undefined;
        if (response.status !== 200 || !Value.Check(leaseSchema, response.body)) {
            throw new Error(`Orkest claim answered ${response.status}.`);
        }
        return { fence: response.body.fenceToken };
    }

    async heartbeat(runId: string, fence: number, leaseSeconds: number): Promise<AgencyAnswer> {
        return answer(
            await this.#call("POST", `/internal/agency/runs/${enc(runId)}/heartbeat`, {
                fence,
                leaseSeconds,
            }),
        );
    }

    /** One progress line: the module's own, or the agent's own words (GHO-258), which the module masked and cut. */
    async progress(runId: string, fence: number, text: string): Promise<AgencyAnswer> {
        return answer(
            await this.#call("POST", `/internal/agency/runs/${enc(runId)}/publish`, {
                fence,
                eventType: "afk.progress",
                agentId: this.#endpoint.workerId,
                toolId: null,
                payload: { text: text.slice(0, AFK_PROGRESS_LIMIT) },
            }),
        );
    }

    async receipt(runId: string, fence: number, receipt: unknown): Promise<AgencyAnswer> {
        const response = await this.#call("POST", `/internal/agency/runs/${enc(runId)}/artifacts`, {
            fence,
            agentId: this.#endpoint.workerId,
            kind: "afk.receipt",
            name: "receipt.json",
            mediaType: "application/json",
            contentBase64: Buffer.from(JSON.stringify(receipt), "utf8").toString("base64"),
            inputs: [],
        });
        if (response.status === 200 || response.status === 201) return { ok: true, final: false };
        return answer(response);
    }

    /** The stored approval for this key: a replay returns the row already there. `undefined` = 409. */
    async requestApproval(
        runId: string,
        fence: number,
        request: AfkApprovalRequest,
    ): Promise<AfkApproval | undefined> {
        const response = await this.#call("POST", `/internal/agency/afk/${enc(runId)}/approvals`, {
            fence,
            ...request,
        });
        if (response.status === 409 || response.status === 404) return undefined;
        if (response.status !== 200 || !Value.Check(afkApprovalSchema, response.body)) {
            throw new Error(`Orkest approval answered ${response.status}.`);
        }
        return response.body;
    }

    /**
     * GHO-242 — parks a run whose start card waits: Father takes the lease back and keeps the run until a person
     * answers. True when parked; any refusal leaves the run with this worker.
     */
    async awaitStart(runId: string, fence: number): Promise<boolean> {
        const response = await this.#call(
            "POST",
            `/internal/agency/afk/${enc(runId)}/await-start`,
            { fence },
        );
        return response.status === 200;
    }

    async approval(runId: string, key: string): Promise<AfkApproval | undefined> {
        const response = await this.#call(
            "GET",
            `/internal/agency/afk/${enc(runId)}/approvals/${enc(key)}`,
        );
        if (response.status === 404) return undefined;
        if (response.status !== 200 || !Value.Check(afkApprovalSchema, response.body)) {
            throw new Error(`Orkest approval answered ${response.status}.`);
        }
        return response.body;
    }

    async complete(runId: string, fence: number, completion: AfkCompletion): Promise<AgencyAnswer> {
        const body =
            completion.kind === "proposed"
                ? { fence, proposed: true, consumed: 1, reason: "done" }
                : completion.kind === "declined"
                  ? {
                        fence,
                        proposed: false,
                        consumed: 1,
                        reason: completion.reason,
                        outcome: "declined",
                    }
                  : { fence, proposed: false, consumed: 1, reason: completion.reason };
        return answer(
            await this.#call("POST", `/internal/agency/runs/${enc(runId)}/complete`, body),
        );
    }

    async #call(
        method: "GET" | "POST",
        path: string,
        body?: unknown,
    ): Promise<{ status: number; body: unknown }> {
        const response = await fetch(`${this.#endpoint.url}${path}`, {
            method,
            headers: {
                "X-Orkest-Worker-Token": this.#endpoint.workerToken,
                ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(10_000),
        });
        if (response.status >= 500) throw new Error(`Orkest answered ${response.status}.`);
        if (response.status === 401 || response.status === 403) {
            throw new Error(`Orkest refused the worker (${response.status}).`);
        }
        const text = await response.text();
        let parsed: unknown = null;
        try {
            parsed = text.length === 0 ? null : JSON.parse(text);
        } catch {
            parsed = null;
        }
        return { status: response.status, body: parsed };
    }
}

function enc(value: string): string {
    return encodeURIComponent(value);
}

function runs(response: { status: number; body: unknown }): AfkRun[] {
    if (response.status !== 200 || !Array.isArray(response.body)) {
        throw new Error(`Orkest answered ${response.status}.`);
    }
    return response.body.filter((item): item is AfkRun => Value.Check(afkRunSchema, item));
}

function answer(response: { status: number; body: unknown }): AgencyAnswer {
    if (response.status === 200) return { ok: true, final: false };
    // 404 gone, 409 revoked/stale/conflict: the run is no longer this owner's.
    if (response.status === 404 || response.status === 409) return { ok: false, final: true };
    throw new Error(`Orkest answered ${response.status}.`);
}
