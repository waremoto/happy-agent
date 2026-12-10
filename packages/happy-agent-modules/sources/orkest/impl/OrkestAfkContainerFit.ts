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
    const headCommit = (await git(projectPath, ["rev-parse", "HEAD"])).trim();
    const entries = await tree(projectPath);
    const paths = new Set(entries.map((e) => e.path));
    const findings: ContainerFitFinding[] = [];
    const add = (
        group: ContainerFitGroup,
        kind: ContainerFitKind,
        text: string,
        evidence: string,
    ) => {
        if (!findings.some((f) => f.group === group && f.text === text))
            findings.push({ group, kind, text, evidence });
    };
    const byBase = (re: RegExp) => entries.filter((e) => re.test(e.path));

    // ---- OS and tools ------------------------------------------------------------------------------------------
    for (const image of byBase(/(^|\/)(Dockerfile|\.devcontainer\/devcontainer\.json)$/)) {
        add("os", "note", "A container image is described in the repository", image.path);
    }
    if (paths.has("ProjectSettings/ProjectVersion.txt")) {
        const version = /m_EditorVersion:\s*(\S+)/.exec(
            (await show(projectPath, "ProjectSettings/ProjectVersion.txt")) ?? "",
        )?.[1];
        add(
            "os",
            "blocker",
            `Unity${version ? ` ${version}` : ""} needs Windows or a licensed editor`,
            "ProjectSettings/ProjectVersion.txt",
        );
    }
    for (const unreal of byBase(/\.uproject$/))
        add("os", "blocker", "Unreal Engine project", unreal.path);
    for (const project of byBase(/\.csproj$/).slice(0, 50)) {
        const text = (await show(projectPath, project.path)) ?? "";
        const m = /<TargetFrameworks?>([^<]*(net4\d*|-windows)[^<]*)<\/TargetFrameworks?>/i.exec(
            text,
        );
        if (m)
            add(
                "os",
                "blocker",
                `.NET target ${m[1]} runs on Windows only`,
                `${project.path}:${lineOf(text, m.index)}`,
            );
    }
    if (paths.has("global.json"))
        add("os", "note", ".NET SDK pinned by global.json (cross-platform)", "global.json");
    const toolchains: Array<[string, string]> = [
        ["pnpm-lock.yaml", "Node with pnpm"],
        ["package-lock.json", "Node with npm"],
        ["yarn.lock", "Node with yarn"],
        ["pyproject.toml", "Python"],
        ["requirements.txt", "Python"],
        ["go.mod", "Go"],
        ["Cargo.toml", "Rust"],
    ];
    for (const [file, label] of toolchains)
        if (paths.has(file)) add("os", "note", `${label} (Linux-ready toolchain)`, file);

    const scriptFiles = ["package.json", "Makefile"].filter((p) => paths.has(p));
    for (const file of scriptFiles) {
        const text = (await show(projectPath, file)) ?? "";
        const win = /\b[\w./-]+\.(bat|cmd)\b/i.exec(text);
        if (win)
            add(
                "os",
                "blocker",
                `Windows batch script ${win[0]} in the build`,
                `${file}:${lineOf(text, win.index)}`,
            );
        const ps = /\b(pwsh|powershell(\.exe)?)\b|\b[\w./-]+\.ps1\b/i.exec(text);
        if (ps)
            add(
                "os",
                "setup",
                `PowerShell in the build (${ps[0]}): the image needs pwsh`,
                `${file}:${lineOf(text, ps.index)}`,
            );
        const abs = /(?<![\w/])[A-Za-z]:[\\/][^\s"']*/.exec(text);
        if (abs)
            add(
                "os",
                "blocker",
                `Absolute Windows path ${abs[0]} in the build`,
                `${file}:${lineOf(text, abs.index)}`,
            );
    }
    const gpuFiles = byBase(
        /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|environment\.ya?ml|(docker-)?compose[^/]*\.ya?ml)$/,
    );
    for (const file of gpuFiles.slice(0, 50)) {
        const text = (await show(projectPath, file.path)) ?? "";
        const gpu = /(torch[^\n]*\+cu\d+|--extra-index-url[^\n]*\/cu\d+|nvidia|cuda)/i.exec(text);
        if (gpu)
            add("os", "blocker", "Needs a GPU (CUDA)", `${file.path}:${lineOf(text, gpu.index)}`);
    }

    // ---- Size ---------------------------------------------------------------------------------------------------
    const sizeBytes = entries.reduce((sum, e) => sum + e.size, 0);
    const largest = [...entries].sort((a, b) => b.size - a.size)[0];
    add(
        "size",
        sizeBytes > LARGE_BYTES ? "setup" : "note",
        `${mb(sizeBytes)} in ${entries.length} tracked files${largest ? `; largest ${largest.path} (${mb(largest.size)})` : ""}`,
        "git ls-tree HEAD",
    );
    const attributes = paths.has(".gitattributes")
        ? ((await show(projectPath, ".gitattributes")) ?? "")
        : "";
    const lfs = /filter=lfs/.exec(attributes);
    if (lfs)
        add(
            "size",
            "setup",
            "Git LFS files: the clone needs LFS",
            `.gitattributes:${lineOf(attributes, lfs.index)}`,
        );

    // ---- Services and secrets -----------------------------------------------------------------------------------
    for (const compose of byBase(/(^|\/)(docker-)?compose[^/]*\.ya?ml$/)) {
        add(
            "services",
            "setup",
            `Compose services (${compose.path}) must be reachable or started beside the run`,
            compose.path,
        );
    }
    for (const example of byBase(/(^|\/)\.env\.(example|sample)$/)) {
        const text = (await show(projectPath, example.path)) ?? "";
        for (const { key, line } of envKeys(text)) {
            if (SERVICE_ENV.test(key))
                add(
                    "services",
                    "setup",
                    `Reaches a service through ${key}`,
                    `${example.path}:${line}`,
                );
            else if (SECRET_ENV.test(key))
                add("secrets", "setup", `Needs the secret ${key}`, `${example.path}:${line}`);
        }
    }
    const settings = paths.has(".claude/settings.json")
        ? ((await show(projectPath, ".claude/settings.json")) ?? "")
        : "";
    try {
        const env = (JSON.parse(settings || "{}") as { env?: Record<string, unknown> }).env ?? {};
        for (const key of Object.keys(env)) {
            if (SECRET_ENV.test(key))
                add(
                    "secrets",
                    "setup",
                    `Agent settings name the secret ${key}`,
                    ".claude/settings.json",
                );
        }
    } catch {
        // An unreadable settings file says nothing about secrets.
    }
    const configs = entries
        .filter((e) => CONFIG_FILE.test(e.path) && e.size <= MAX_READ)
        .slice(0, MAX_CONFIG_FILES);
    for (const file of configs) {
        const text = (await show(projectPath, file.path)) ?? "";
        const re = /(?:localhost|127\.0\.0\.1|host\.docker\.internal):(\d{2,5})/g;
        for (let m = re.exec(text); m !== null; m = re.exec(text)) {
            const service = KNOWN_PORTS[m[1]!];
            if (service)
                add(
                    "services",
                    "setup",
                    `Reaches ${service} on the host (port ${m[1]})`,
                    `${file.path}:${lineOf(text, m.index)}`,
                );
        }
        const secretFile = /infrastructure\/docker\/\.env|happy-afk-[\w-]+\/worker\.token/.exec(
            text,
        );
        if (secretFile)
            add(
                "secrets",
                "setup",
                `Reads an operator secret file (${secretFile[0]})`,
                `${file.path}:${lineOf(text, secretFile.index)}`,
            );
    }

    if (!findings.some((f) => f.group === "services"))
        add("services", "note", "No services found", "repository");
    if (!findings.some((f) => f.group === "secrets"))
        add("secrets", "note", "No secrets found", "repository");

    const level: ContainerFitLevel = findings.some((f) => f.kind === "blocker")
        ? "poor"
        : findings.some((f) => f.kind === "setup")
          ? "needs_setup"
          : "good";
    return {
        level,
        headCommit,
        scannedAt: now().toISOString(),
        sizeBytes,
        files: entries.length,
        findings,
        recommendation: containerFitRecommendation(level, findings),
    };
}
