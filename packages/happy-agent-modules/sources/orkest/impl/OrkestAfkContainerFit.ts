import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * GHO-240 (Orkest D-85) — how well a project suits a container, read from its checkout without running any of it.
 *
 * Only `git` reads the repository (`rev-parse`, `ls-tree`, `show`) at HEAD; nothing in the project is executed. Each
 * finding is a blocker (a container cannot do the work), a setup need (it can, once something is provided) or a note,
 * and names its evidence, so the start card never states a guess as a fact. The level follows from the findings:
 * Poor with a blocker, Needs setup with a setup need, Good otherwise. Design: orkest
 * `docs/design/unattended-run-placement.md` §5.
 */
export type ContainerFitGroup = "os" | "size" | "services" | "secrets";
export type ContainerFitKind = "blocker" | "setup" | "note";
export type ContainerFitLevel = "good" | "needs_setup" | "poor";

export interface ContainerFitFinding {
    readonly group: ContainerFitGroup;
    readonly kind: ContainerFitKind;
    readonly text: string;
    /** A repository path (with a line when one applies), never a guess. */
    readonly evidence: string;
}

export interface ContainerFitReport {
    readonly level: ContainerFitLevel;
    readonly headCommit: string;
    readonly scannedAt: string;
    readonly sizeBytes: number;
    readonly files: number;
    readonly findings: readonly ContainerFitFinding[];
    readonly recommendation: string;
}

/** The lab1 services a project may reach on localhost (Ghost CLAUDE.md, infrastructure). */
const KNOWN_PORTS: Readonly<Record<string, string>> = {
    "5432": "Postgres",
    "5433": "Postgres (Ghost)",
    "6379": "Redis",
    "6380": "Redis (Ghost)",
    "4222": "NATS",
    "9000": "Medusa",
    "5200": "Ghost Father",
    "3002": "GhostShell",
    "11434": "Ollama",
};

const SERVICE_ENV =
    /^(DATABASE_URL|POSTGRES_[A-Z_]*|PG[A-Z]+|REDIS_URL|NATS_URL|MONGO[A-Z_]*|AMQP_URL|RABBITMQ_[A-Z_]*)$/;
const SECRET_ENV = /(SECRET|TOKEN|PASSWORD|PRIVATE|API_KEY|_KEY$|^KEY_)/;
const CONFIG_FILE =
    /(^|\/)(package\.json|Makefile|[^/]*\.(json|ya?ml|toml|env\.example|ini|cfg)|\.env\.example|\.env\.sample)$/i;
const MAX_READ = 256 * 1024;
const MAX_CONFIG_FILES = 200;
const LARGE_BYTES = 2 * 1024 * 1024 * 1024;

interface TreeEntry {
    readonly path: string;
    readonly size: number;
}

async function git(
    projectPath: string,
    args: readonly string[],
    maxBuffer = 16 * 1024 * 1024,
): Promise<string> {
    const { stdout } = await execFileAsync("git", ["-C", projectPath, ...args], {
        windowsHide: true,
        timeout: 30_000,
        maxBuffer,
    });
    return stdout;
}

async function tree(projectPath: string): Promise<TreeEntry[]> {
    const out = await git(projectPath, ["ls-tree", "-r", "-l", "-z", "HEAD"], 64 * 1024 * 1024);
    const entries: TreeEntry[] = [];
    for (const record of out.split("\0")) {
        // "<mode> <type> <object> <size>\t<path>"
        const tab = record.indexOf("\t");
        if (tab < 0) continue;
        const [, type, , size] = record.slice(0, tab).trim().split(/\s+/);
        if (type !== "blob") continue;
        entries.push({ path: record.slice(tab + 1), size: Number(size) || 0 });
    }
    return entries;
}

async function show(projectPath: string, path: string): Promise<string | undefined> {
    try {
        const text = await git(projectPath, ["show", `HEAD:${path}`], MAX_READ * 2);
        return text.length > MAX_READ ? text.slice(0, MAX_READ) : text;
    } catch {
        return undefined;
    }
}

function lineOf(text: string, index: number): number {
    return text.slice(0, index).split("\n").length;
}

function envKeys(text: string): Array<{ key: string; line: number }> {
    const keys: Array<{ key: string; line: number }> = [];
    text.split(/\r?\n/).forEach((raw, i) => {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw);
        if (m) keys.push({ key: m[1]!, line: i + 1 });
    });
    return keys;
}

function mb(bytes: number): string {
    return bytes >= 1024 * 1024 * 1024
        ? `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
        : `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

/** The one-line recommendation the start card shows under the fit level. */
export function containerFitRecommendation(
    level: ContainerFitLevel,
    findings: readonly ContainerFitFinding[],
): string {
    if (level === "poor") {
        const blocker = findings.find((f) => f.kind === "blocker");
        return `This project needs the host today: ${blocker?.text ?? "a blocker was found"}.`;
    }
    if (level === "needs_setup")
        return "This project can work in a container once its setup needs are provided.";
    return "This project suits a container. Move it there once a container place exists.";
}

export async function scanContainerFit(
    projectPath: string,
    now: () => Date = () => new Date(),
): Promise<ContainerFitReport> {
    // GHO-240.2.1 red: the contract without the scan.
    const headCommit = (await git(projectPath, ["rev-parse", "HEAD"])).trim();
    void tree;
    void show;
    void lineOf;
    void envKeys;
    void mb;
    return {
        level: "good",
        headCommit,
        scannedAt: now().toISOString(),
        sizeBytes: 0,
        files: 0,
        findings: [],
        recommendation: containerFitRecommendation("good", []),
    };
}
