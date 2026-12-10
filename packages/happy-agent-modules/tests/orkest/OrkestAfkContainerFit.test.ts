import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { scanContainerFit } from "../../sources/orkest/impl/OrkestAfkContainerFit.js";

// GHO-240.2.1 (Orkest D-85) — the container-fit scan reads a checkout with git only and grades it.
const made: string[] = [];
afterEach(async () => {
    for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "afk-fit-"));
    made.push(dir);
    for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), text);
    }
    const git = (...args: string[]) =>
        execFileSync("git", ["-C", dir, ...args], { windowsHide: true });
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fixture");
    return dir;
}

describe("container fit scan", () => {
    it("grades a Node and pnpm project with no services or secrets Good", async () => {
        const dir = await repo({
            "package.json": JSON.stringify({ name: "ramfarm", scripts: { test: "vitest run" } }),
            "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
            "src/index.ts": "export const x = 1;\n",
        });
        const report = await scanContainerFit(dir, () => new Date("2026-12-10T00:00:00Z"));
        expect(report.level).toBe("good");
        expect(report.headCommit).toMatch(/^[0-9a-f]{40}$/);
        expect(report.scannedAt).toBe("2026-12-10T00:00:00.000Z");
        expect(report.findings).toContainEqual(
            expect.objectContaining({ group: "os", kind: "note", evidence: "pnpm-lock.yaml" }),
        );
        expect(report.findings).toContainEqual(
            expect.objectContaining({ group: "services", text: "No services found" }),
        );
        expect(report.findings).toContainEqual(
            expect.objectContaining({ group: "secrets", text: "No secrets found" }),
        );
        expect(report.findings.some((f) => f.kind !== "note")).toBe(false);
        expect(report.recommendation).toMatch(/suits a container/);
    });

    it("grades a Unity project Poor with the editor version as the blocker", async () => {
        const dir = await repo({
            "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 2022.3.20f1\n",
            "Assets/Main.cs": "class Main {}\n",
        });
        const report = await scanContainerFit(dir);
        expect(report.level).toBe("poor");
        expect(report.findings).toContainEqual({
            group: "os",
            kind: "blocker",
            text: "Unity 2022.3.20f1 needs Windows or a licensed editor",
            evidence: "ProjectSettings/ProjectVersion.txt",
        });
        expect(report.recommendation).toMatch(/needs the host today: Unity 2022\.3\.20f1/);
    });

    it("grades secrets, a compose service and a host port Needs setup, each with its evidence line", async () => {
        const dir = await repo({
            "package.json": JSON.stringify({ name: "api", scripts: { dev: "node server.js" } }),
            ".env.example":
                "PORT=3000\nDATABASE_URL=postgres://localhost:5433/app\nSTRIPE_SECRET=\n",
            "docker-compose.yml": "services:\n  db:\n    image: postgres:15\n",
            "config/app.json": JSON.stringify({ redis: "redis://localhost:6380" }),
        });
        const report = await scanContainerFit(dir);
        expect(report.level).toBe("needs_setup");
        expect(report.findings).toContainEqual(
            expect.objectContaining({
                group: "secrets",
                kind: "setup",
                text: "Needs the secret STRIPE_SECRET",
                evidence: ".env.example:3",
            }),
        );
        expect(report.findings).toContainEqual(
            expect.objectContaining({
                group: "services",
                kind: "setup",
                evidence: ".env.example:2",
            }),
        );
        expect(report.findings).toContainEqual(
            expect.objectContaining({ group: "services", evidence: "docker-compose.yml" }),
        );
        expect(report.findings).toContainEqual(
            expect.objectContaining({
                group: "services",
                text: "Reaches Redis (Ghost) on the host (port 6380)",
                evidence: "config/app.json:1",
            }),
        );
        expect(report.findings.some((f) => f.kind === "blocker")).toBe(false);
    });

    it("never reads the working tree: an uncommitted file is not part of the report", async () => {
        const dir = await repo({ "package.json": "{}" });
        await writeFile(join(dir, ".env.example"), "API_TOKEN=\n");
        const report = await scanContainerFit(dir);
        expect(report.findings.some((f) => f.text.includes("API_TOKEN"))).toBe(false);
    });
});
