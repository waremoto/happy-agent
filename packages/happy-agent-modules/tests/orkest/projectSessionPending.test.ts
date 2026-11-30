import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { OrkestSessionAnswer } from "../../sources/orkest/impl/OrkestSessionClient.js";
import {
    PENDING_NOT_READ,
    pendingTextOf,
    pendingTurn,
} from "../../sources/orkest/impl/projectSessionPending.js";

// GHO-213 — before a project turn the agent is told what waits on the person, when that changed, from the dashboard's one
// pending read. A failed read is said in words; an older dashboard adds nothing.

const call = { session: "0b6f1a52-6a0e-4f7b-9d39-5f8f0d1c2a11", fence: 3, projectId: "p1" };
const ok = (text: unknown): OrkestSessionAnswer => ({ ok: true, status: 200, body: { text } });
const no = (status: number, error: string): OrkestSessionAnswer => ({ ok: false, status, error });

function harness(answers: (OrkestSessionAnswer | Error)[]) {
    let seen: string | undefined;
    return {
        seen: () => seen,
        deps: {
            tool: async () => {
                const a = answers.shift()!;
                if (a instanceof Error) throw a;
                return a;
            },
            call,
            read: async () => seen,
            write: async (t: string) => {
                seen = t;
            },
        },
    };
}

describe("what waits on the person before a turn", () => {
    it("is told once, again when it changes, and not when it did not", async () => {
        const h = harness([
            ok("one card waits"),
            ok("one card waits"),
            ok("the person rejected it"),
        ]);
        expect(await pendingTurn(h.deps)).toBe("one card waits");
        expect(await pendingTurn(h.deps)).toBeNull();
        expect(await pendingTurn(h.deps)).toBe("the person rejected it");
    });

    it("a failed read replaces what was said before, and the next good read replaces that", async () => {
        const h = harness([
            ok("one card waits"),
            new Error("network"),
            no(503, "x"),
            ok("one card waits"),
        ]);
        await pendingTurn(h.deps);
        expect(await pendingTurn(h.deps)).toBe(PENDING_NOT_READ);
        expect(await pendingTurn(h.deps)).toBeNull();
        expect(await pendingTurn(h.deps)).toBe("one card waits");
    });

    it("an empty body is not read; an older dashboard and a doc session add nothing", () => {
        expect(pendingTextOf(ok(undefined))).toBe(PENDING_NOT_READ);
        expect(pendingTextOf(ok("  "))).toBe(PENDING_NOT_READ);
        expect(pendingTextOf(ok("x".repeat(20_000)))).toMatch(/cut here and not complete/);
        expect(pendingTextOf(no(404, "ORKEST_SESSION_UNKNOWN_TOOL"))).toBeNull();
        expect(pendingTextOf(no(403, "ORKEST_SESSION_NOT_PROJECT"))).toBeNull();
        expect(PENDING_NOT_READ).toMatch(/do not say that nothing is/);
    });

    it("the module asks only for a project session and steers it hidden from the person", () => {
        const src = readFileSync(
            new URL("../../sources/orkest/OrkestModule.ts", import.meta.url),
            "utf8",
        );
        expect(src).toMatch(/session\.project\.scope\.kind === "project"\s*\? pendingTurn\(/);
        expect(src).toContain('steer("orkest-pending", pending)');
    });
});
