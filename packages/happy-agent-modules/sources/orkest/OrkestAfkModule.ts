import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, realpath, rmdir, symlink } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import {
    withAgentDatabase,
    type AgentBaseToolCall,
    type AgentBaseToolCallDecision,
    type AgentModule,
    type AgentModuleHooks,
    type AgentModuleScope,
    type AgentSystemRef,
    type AnyAgentTool,
} from "@slopus/happy-agent-base";
import type { MessageMode } from "@slopus/happy-agent-client";
import {
    providerModelFamily,
    type SessionEvent,
    type SessionReasoningEffort,
} from "@slopus/happy-providers";
import { delay, detach, isAbortedError, withLifetime, type Context } from "@steve.kite/stdlib";

import { AbortModule } from "../abort/index.js";
import { CollaborationModule } from "../collaboration/index.js";
import { ConfigModule } from "../config/index.js";
import { senderAgentIdMetadata, USER_MESSAGE_ORIGIN_METADATA } from "../impl/messageOrigin.js";
import { TasksModule, type TaskRecord } from "../tasks/index.js";
import {
    AFK_PROGRESS_LIMIT,
    OrkestAfkClient,
    type AfkApproval,
    type AfkCompletion,
    type AfkRun,
    type OrkestAfkEndpoint,
} from "./impl/OrkestAfkClient.js";
import { scanContainerFit } from "./impl/OrkestAfkContainerFit.js";
import {
    AFK_HELPER_ANSWER_LIMIT,
    AFK_HELPER_LIMIT,
    afkHelperPrompt,
    afkHelperReceipt,
    afkHelperSeconds,
    afkHelperTier,
    afkHelperTool,
    type AfkHelper,
    type AfkHelperInput,
} from "./impl/OrkestAfkHelper.js";
import { OrkestAfkSingleRunClient } from "./impl/OrkestAfkSingleRunClient.js";
import {
    acquireOrkestAfkProjectLock,
    projectPathsResolveInside,
    projectPathIsProtected,
    projectRuleDecision,
    resolveOrkestAfkProject,
    type OrkestAfkProject,
    type OrkestAfkProjectLockRelease,
} from "./impl/OrkestAfkProjects.js";

/** How often the owner reads Orkest, and how often a waiting call re-reads its approval. */
const POLL_MS = 2_000;
const APPROVAL_POLL_MS = 2_000;
/** The lease asked for at each claim and heartbeat, and how often it is renewed. */
const LEASE_SECONDS = 120;
const HEARTBEAT_MS = 30_000;
/** Ordinary progress lines are rate-limited; start, approval and end lines always go out. */
const PROGRESS_MS = 5_000;
/** How long a call waits for its own line, and the lines before it, to reach Orkest; they still go out after that. */
const PROGRESS_WAIT_MS = 10_000;
/** What is kept of a text block, from its beginning, until it ends and is masked and cut for the chat. */
const WORDS_LIMIT = 16_000;
/** A declined run whose model keeps going is ended anyway after this long. */
const DECLINE_GRACE_MS = 60_000;
const SUMMARY_LIMIT = 4_000;
const PREVIEW_LIMIT = 4_000;
/** GHO-240 — the start card's content stays under Father's limit for an approval detail (16 000 UTF-8 bytes). */
const START_DETAIL_LIMIT = 15_000;
/** GHO-240 — why "Move to a container" cannot be chosen yet. */
/** GHO-242 — whether a container place exists is Orkest's to say when it shows the start card, not the worker's. */
export const AFK_CONTAINER_SHOWN_BY_ORKEST =
    "Orkest shows whether a container place is available when it shows this card";

/**
 * Tools that only read; they run without asking when what they read is inside the run's folder
 * (`afkReadStaysInside`). The names are each vendor's
 * own (Claude/Kimi `Read`, `Glob`, `Grep`, `ReadMediaFile`; Grok `read_file`, `list_dir`, `grep`;
 * Codex `view_image`). Everything else, shells included, waits for a person's approval.
 */
export const AFK_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
    "Read",
    "Glob",
    "Grep",
    "ReadMediaFile",
    "read_file",
    "list_dir",
    "grep",
    "view_image",
]);

/**
 * The arguments of the read-only tools that name a path (each vendor's spelling). `pattern` is a path
 * only for the listing tools; Grep's `pattern` is a regular expression.
 */
const AFK_PATH_ARGUMENTS: ReadonlySet<string> = new Set([
    "file_path",
    "path",
    "paths",
    "notebook_path",
    "directory",
    "dir",
    "target_directory",
    "absolute_path",
    "image_path",
]);
const AFK_PATTERN_IS_PATH: ReadonlySet<string> = new Set(["Glob", "list_dir"]);

/**
 * Shell tools a mapped project's trusted policy may allow by a bare rule (`"Bash"`, `"PowerShell"`).
 * A rule with a specifier, such as `Bash(git status:*)`, does not count: a command line cannot be
 * confined by pattern, so a project either trusts its shells in full or every shell call asks.
 * The operator opts in per project by committing the rule at the pinned policy revision.
 */
export const AFK_SHELL_TOOLS: ReadonlySet<string> = new Set(["Bash", "PowerShell"]);

/** The arguments a shell call may use to name its working directory (each vendor's spelling). */
const AFK_SHELL_DIRECTORY_ARGUMENTS = ["cwd", "workdir", "working_directory", "directory"] as const;

/**
 * True when every path a read-only call names resolves inside the run's own folder (GHO-189 audit).
 * Only then does it run unasked; a read anywhere else (the worker's token files, the operator's
 * `.env`, another run) goes to a person like any other action. Anything it cannot read as a path
 * counts as outside, so the check fails toward asking.
 */
export function afkReadStaysInside(tool: string, directory: string, args: unknown): boolean {
    if (args === null || args === undefined) return true;
    if (typeof args !== "object" || Array.isArray(args)) return false;
    const root = resolve(directory);
    for (const [name, value] of Object.entries(args as Record<string, unknown>)) {
        const isPath =
            AFK_PATH_ARGUMENTS.has(name) || (name === "pattern" && AFK_PATTERN_IS_PATH.has(tool));
        if (!isPath || value === undefined || value === null) continue;
        const values = Array.isArray(value) ? value : [value];
        for (const candidate of values) {
            if (typeof candidate !== "string") return false;
            if (candidate.trim() === "") continue;
            if (candidate.startsWith("~")) return false;
            const inside = relative(root, resolve(root, candidate));
            if (inside.startsWith("..") || isAbsolute(inside)) return false;
        }
    }
    return true;
}

const execFileAsync = promisify(execFile);

/** One git command in a folder, its trimmed output. */
async function gitIn(path: string, ...args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", ["-C", path, ...args], {
        timeout: 120_000,
        windowsHide: true,
    });
    return stdout.toString().trim();
}

/**
 * GHO-241 — calls that never reach a person: waiting, and reading what an earlier shell call printed. They touch nothing
 * outside the run (operator, 2026-12-10: "making approval a rare need").
 */
export const AFK_HARMLESS_TOOLS: ReadonlySet<string> = new Set([
    "wait",
    "wait_until",
    "BashOutput",
    "PowerShellOutput",
    "TaskOutput",
    "get_command_or_subagent_output",
]);

/** Every vendor's shell tool, and the argument that holds its command line. */
const AFK_ANY_SHELL: ReadonlyMap<string, string> = new Map([
    ["Bash", "command"],
    ["PowerShell", "command"],
    ["exec_command", "cmd"],
    ["run_terminal_command", "command"],
]);

/**
 * GHO-241 — one read-only git command: `git status|diff|log|show` with plain arguments. No shell metacharacters (so
 * nothing chains, pipes, redirects or substitutes), no option that writes a file, compares outside the repository or
 * runs a configured program, and no absolute or parent path.
 */
export function afkReadOnlyGit(command: string): boolean {
    const line = command.trim();
    if (line.length === 0 || line.length > 300) return false;
    if (/[;&|<>`$(){}\[\]*?!\n\r\\"']/.test(line)) return false;
    const words = line.split(/\s+/);
    if (words[0] !== "git") return false;
    if (!["status", "diff", "log", "show"].includes(words[1] ?? "")) return false;
    for (const word of words.slice(2)) {
        if (/^--(output|no-index|ext-diff|exec|textconv)/.test(word)) return false;
        if (word.startsWith("-c") && !word.startsWith("--")) return false;
        if (word.startsWith("/") || word.startsWith("~") || /^[A-Za-z]:/.test(word)) return false;
        if (word.split("/").includes("..")) return false;
    }
    return true;
}

/** GHO-241 — a file that usually holds a secret: reading it still asks, even inside the project. */
export function afkSecretPath(path: string): boolean {
    const name = (path.replaceAll("\\", "/").split("/").pop() ?? "").toLowerCase();
    return (
        name === ".env" ||
        name.startsWith(".env.") ||
        /\.(pem|key|p12|pfx|keystore|jks)$/.test(name) ||
        /^id_(rsa|dsa|ecdsa|ed25519)/.test(name) ||
        /^secrets?\.(json|ya?ml|toml|env|txt)$/.test(name) ||
        name === ".npmrc" ||
        name === ".netrc" ||
        name === ".pgpass"
    );
}

const SUMMARY_MAX = 200;

/** GHO-241 — what the run wants, as one plain line: "MM-206 wants to wait 20 seconds". */
export function afkAskSummary(workLabel: string, tool: string, args: unknown): string {
    const record =
        args !== null && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
    const text = (value: unknown): string =>
        typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    const path = text(
        record.file_path ?? record.path ?? record.notebook_path ?? record.absolute_path,
    );
    let action: string;
    const shellArgument = AFK_ANY_SHELL.get(tool);
    if (tool === "wait") {
        const duration = record.duration;
        action =
            typeof duration === "string" || typeof duration === "number"
                ? `wait ${duration}`
                : duration !== null && typeof duration === "object"
                  ? `wait ${Object.entries(duration as Record<string, unknown>)
                        .map(([unit, amount]) => `${String(amount)} ${unit}`)
                        .join(" ")}`
                  : "wait";
    } else if (tool === "wait_until") {
        action = `wait until ${text(String(record.at ?? ""))}`.trim();
    } else if (shellArgument !== undefined) {
        const description = text(record.description).replace(/[.\s]+$/, "");
        action =
            description.length > 0
                ? description.charAt(0).toLowerCase() + description.slice(1)
                : `run \`${text(record[shellArgument])}\``;
    } else if ((tool === "Write" || tool === "write_file") && path) action = `write ${path}`;
    else if ((tool === "Edit" || tool === "search_replace" || tool === "apply_patch") && path)
        action = `edit ${path}`;
    else if (AFK_READ_ONLY_TOOLS.has(tool) && path) action = `read ${path}`;
    else if (typeof record.url === "string") action = `open ${text(record.url)}`;
    else if (typeof record.query === "string" && /search/i.test(tool))
        action = `search the web for "${text(record.query)}"`;
    else action = `use ${tool}`;
    const line = `${workLabel} wants to ${action}`;
    return line.length <= SUMMARY_MAX ? line : `${line.slice(0, SUMMARY_MAX - 1)}…`;
}

/**
 * GHO-243 — one progress line per call that ran: the tool and what it runs. The ticket's chat lists these, so
 * credentials written into a command are masked.
 */
export function afkProgressLine(tool: string, args: unknown): string {
    const record =
        args !== null && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
    const text = (value: unknown): string =>
        typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    const path = text(
        record.file_path ?? record.path ?? record.notebook_path ?? record.absolute_path,
    );
    const shellArgument = AFK_ANY_SHELL.get(tool);
    const pattern = text(record.pattern);
    const detail =
        shellArgument !== undefined
            ? text(record.description).replace(/[.\s]+$/, "") || text(record[shellArgument])
            : pattern
              ? path
                  ? `${pattern} in ${path}`
                  : pattern
              : path || text(record.url) || text(record.query);
    return afkChatLine(`Running: ${tool}${detail ? ` — ${detail}` : ""}`);
}

function afkMasked(text: string): string {
    return text
        .replace(/(bearer\s+)[^\s'"]+/gi, "$1***")
        .replace(/((?:token|password|secret|api[_-]?key)\s*[=:]\s*)(?!bearer)[^\s'";]+/gi, "$1***");
}

/**
 * GHO-258 — what the agent said, for the run's chat: the prefix and the text with its line breaks, credentials masked
 * and then cut at the end with an ellipsis. `undefined` when there is nothing to say.
 */
export function afkSaysLine(prefix: string, text: string): string | undefined {
    // Neither is text to Orkest's database: NUL, and half of a surrogate pair at the cut.
    const said = afkMasked(text.replaceAll("\u0000", "").trim());
    if (said.length === 0) return undefined;
    const line = `${prefix}${said}`;
    // Words that outgrew the buffer lost their end there, even when masking made the rest short again.
    if (line.length <= AFK_PROGRESS_LIMIT && text.length <= WORDS_LIMIT) return line;
    return `${line.slice(0, AFK_PROGRESS_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** A text block as it grows: its beginning is what is kept, at least WORDS_LIMIT of it. */
function grow(words: string, delta: string): string {
    return words.length > WORDS_LIMIT ? words : words + delta;
}

/** The last `limit` characters, with an ellipsis in front when the beginning is missing. */
function tail(text: string, limit: number): string {
    return text.length <= limit ? text : `…${text.slice(1 - limit)}`;
}

/** One line for the run's chat: credentials masked, cut to its length. */
function afkChatLine(text: string): string {
    const line = afkMasked(text);
    return line.length <= SUMMARY_MAX ? line : `${line.slice(0, SUMMARY_MAX - 1)}…`;
}

/** GHO-241 — the agent's own last words before a call, as the ask's reason: one paragraph, at most 300 characters. */
function afkOwnWords(text: string): string {
    const paragraphs = text
        .split(/\n\s*\n/)
        .map((part) => part.replace(/\s+/g, " ").trim())
        .filter(Boolean);
    const last = paragraphs.at(-1) ?? "";
    if (last.length <= 300) return last;
    const sentences = last.match(/[^.!?]+[.!?]+/g) ?? [last];
    const sentence = (sentences.at(-1) ?? last).trim();
    return sentence.length <= 300 ? sentence : `${sentence.slice(0, 299)}…`;
}

type Outcome = "proposed" | "declined" | "stopped" | "failed";

interface ToolCallRecord {
    readonly tool: string;
    readonly inputSha256: string;
    decision: "ran" | "approved" | "denied";
    /** GHO-254 — the helper that made the call; absent for the run's own agent. */
    readonly helper?: string;
}

interface HeldRun {
    readonly runId: string;
    readonly title: string;
    readonly workLabel: string;
    readonly taskId: string;
    readonly agentId: string;
    /** The task folder the agent works in; read-only tools run unasked only inside it. */
    readonly directory: string;
    readonly project: OrkestAfkProject | undefined;
    readonly releaseProjectLock: OrkestAfkProjectLockRelease | undefined;
    fence: number;
    lastHeartbeat: number;
    lastProgress: number;
    stopRequested: boolean;
    lost: boolean;
    /** Set when a person declined a call: the run ends declined once the loop settles. */
    declinedAt?: number;
    ending: Promise<void> | undefined;
    receiptPublished: boolean;
    readonly toolCalls: ToolCallRecord[];
    readonly approvals: Map<
        string,
        { key: string; tool: string; state: string; answeredBy: string | null }
    >;
    /** GHO-254 — every helper this run started, by its agent. */
    readonly helpers: Map<string, AfkHelper>;
    turns: number;
    text: string;
    lastText: string;
    /** GHO-241 — what the agent said just before its next call; read once, by that call's ask. */
    intent: string;
    /** GHO-258 — the text block being written, from its beginning: what the chat shows when it ends. */
    words: string;
    /** GHO-258 — the run's lines go out one after another, in the order they happened. */
    publishing: Promise<void>;
    /** GHO-241.6 — approval keys already used to run a call: an approval lets one call through, once. */
    readonly spentApprovals: Set<string>;
    deadlineAt?: number;
    deadlineExpired: boolean;
    deadlineTimer?: ReturnType<typeof setTimeout>;
    deadlineStop?: Promise<void>;
    /** GHO-240 — set once a person approved the start card: the run works directly on this host. */
    placement?: "host";
    startApproval?: {
        key: string;
        approvalId: string | null;
        policyRevision: string;
        answeredBy: string | null;
        answeredAt: string | null;
    };
    /** GHO-240 — a person chose "Don't run" on the start card. */
    startDeclined?: boolean;
    /** GHO-240 — the start (card, then brief) still to do, and the attempt in flight; the owner loop never waits on it. */
    pendingStart?: (() => Promise<void>) | undefined;
    starting?: Promise<void> | undefined;
}

/**
 * Happy as the unattended (AFK) owner of Orkest runs (GHO-189.3).
 *
 * Orkest admits an unattended run and leaves a dispatch intent; this module drains it into a Happy
 * task with identities derived from the run, acknowledges the intent with that task, claims the run
 * and sends the brief as the task's first message. The agent then works on its own, but only the
 * read-only tools run directly: every other call is put to a person through Orkest's approval
 * endpoint and waits for the answer. When the loop settles the module publishes a receipt and
 * completes the run as proposed; a denial, a stop request or a failure completes it accordingly.
 *
 * Enabled only with `ORKEST_AFK_URL`, `ORKEST_AFK_WORKER_TOKEN_FILE` and
 * `ORKEST_AFK_MODEL`, and only on an attended-only installation: Orkest's queue is the scheduler.
 */
export class OrkestAfkModule implements AgentModule {
    readonly name = "orkest-afk";
    readonly #config: ConfigModule;
    readonly #tasks: TasksModule;
    readonly #abort: AbortModule;
    readonly #collaboration: CollaborationModule;
    readonly #held = new Map<string, HeldRun>();
    readonly #stop = new AbortController();
    #agents: AgentSystemRef | undefined;
    #client: OrkestAfkClient | undefined;
    /** GHO-242 (D-86) — set in a container place: one run from its run file, nobody asked, exit at its end. */
    #singleRun: OrkestAfkSingleRunClient | undefined;
    #singleRunBase: string | null = null;
    #root: Context | undefined;
    #loop: Promise<void> | undefined;
    #status: "disabled" | "refused" | "running" = "disabled";
    #lastError: string | null = null;

    constructor(
        config: ConfigModule,
        tasks: TasksModule,
        abort: AbortModule,
        collaboration: CollaborationModule,
    ) {
        this.#config = config;
        this.#tasks = tasks;
        this.#abort = abort;
        this.#collaboration = collaboration;
    }

    /** For diagnostics: whether the owner runs, how many runs it holds and the last failure. */
    get status(): { state: string; runs: number; lastError: string | null } {
        return { state: this.#status, runs: this.#held.size, lastError: this.#lastError };
    }

    readonly beforeStart = (ctx: Context, agents: AgentSystemRef): AgentModuleHooks => {
        this.#agents = agents;
        return {
            tools: (_hookCtx, scope) => this.#helperTools(scope),
            beforeToolCall: (hookCtx, scope, call) => this.#beforeToolCall(hookCtx, scope, call),
            onEvent: (_hookCtx, scope, event) => this.#observe(scope.agent.id, event),
            afterTurn: (_hookCtx, scope) => {
                const speaker =
                    this.#byAgent(scope.agent.id) ?? this.#byHelper(scope.agent.id)?.helper;
                if (speaker !== undefined) speaker.turns += 1;
                return undefined;
            },
            afterAgentSettled: (hookCtx, scope, settlement) => {
                this.#byHelper(scope.agent.id)?.helper.settle(settlement.error);
                const held = this.#byAgent(scope.agent.id);
                if (held === undefined || held.ending !== undefined) return;
                if (this.#stop.signal.aborted || hookCtx.lifetime?.aborted) return;
                if (held.lost || held.stopRequested) return;
                if (this.#deadlineReached(held)) {
                    void this.#expireDeadline(held);
                    return;
                }
                // Not awaited: the settlement hook must not wait on Orkest.
                void this.#end(
                    held,
                    held.declinedAt !== undefined
                        ? "declined"
                        : settlement.error === undefined
                          ? "proposed"
                          : "failed",
                    settlement.error,
                );
            },
            afterStart: () => {
                const endpoint = this.#config.orkestAfk;
                if (endpoint === undefined) return;
                if (this.#config.attendedOnly !== true) {
                    // A Happy that could start work itself would be a second scheduler.
                    this.#status = "refused";
                    this.#lastError = "Orkest AFK runs need [features] attended_only = true.";
                    return;
                }
                const mode = this.#mode(endpoint);
                if (typeof mode === "string") {
                    this.#status = "refused";
                    this.#lastError = mode;
                    return;
                }
                // Before the first run is drained, so no run's shell starts unmarked.
                this.#config.markUnattendedProcess();
                const root = withAgentDatabase(detach(ctx).named("orkest-afk-owner"), ctx.db);
                const lifetime =
                    ctx.lifetime === undefined
                        ? this.#stop.signal
                        : AbortSignal.any([ctx.lifetime, this.#stop.signal]);
                this.#root = withLifetime(root, lifetime);
                if (endpoint.singleRun !== undefined) {
                    // A container place: the launcher outside holds the lease and the sandbox is the container.
                    this.#status = "running";
                    const ownerCtx = this.#root;
                    this.#loop = OrkestAfkSingleRunClient.load(endpoint, endpoint.singleRun).then(
                        (client) => {
                            this.#client = client;
                            this.#singleRun = client;
                            return this.#run(ownerCtx, client, endpoint, {
                                ...mode,
                                permissionMode: "full_access",
                            });
                        },
                        (error: unknown) => {
                            this.#status = "refused";
                            this.#lastError = `ORKEST_AFK_SINGLE_RUN: ${error instanceof Error ? error.message : String(error)}`;
                        },
                    );
                    return;
                }
                this.#client = new OrkestAfkClient(endpoint);
                this.#status = "running";
                this.#loop = this.#run(this.#root, this.#client, endpoint, mode);
            },
        };
    };

    async close(): Promise<void> {
        this.#stop.abort();
        await this.#loop?.catch(() => undefined);
        await Promise.all(
            [...this.#held.values()].map(async (held) => {
                await held.ending?.catch(() => undefined);
                held.lost = true;
                await held.releaseProjectLock?.();
            }),
        );
    }

    /** The mode every AFK task opens with, or why there is none. */
    #mode(endpoint: OrkestAfkEndpoint): MessageMode | string {
        const separator = endpoint.model.indexOf(":");
        let providerId: string | undefined;
        let modelId: string;
        if (separator > 0) {
            providerId = endpoint.model.slice(0, separator);
            modelId = endpoint.model.slice(separator + 1);
        } else {
            modelId = endpoint.model;
        }
        let effort = "medium";
        try {
            const known = this.#config.models.find(
                (model) =>
                    model.id === modelId &&
                    (providerId === undefined || model.providerId === providerId),
            );
            providerId ??= known?.providerId;
            if (known !== undefined) effort = known.defaultEffort;
        } catch {
            // No catalog yet: an explicit provider still works.
        }
        if (providerId === undefined || modelId.length === 0) {
            return "ORKEST_AFK_MODEL must be <providerId>:<modelId> or a model id the catalog knows.";
        }
        if (providerModelFamily(modelId) === "foreign") {
            // A native harness runs its own tools, so no call of it could be put to a person.
            return "ORKEST_AFK_MODEL names a native agent harness; AFK runs need a Happy-run model.";
        }
        return {
            providerId,
            modelId,
            effort,
            serviceTier: null,
            permissionMode: "workspace_write",
        };
    }

    async #run(
        ctx: Context,
        client: OrkestAfkClient,
        endpoint: OrkestAfkEndpoint,
        mode: MessageMode,
    ): Promise<void> {
        while (!this.#stop.signal.aborted) {
            try {
                await this.#tick(ctx, client, endpoint, mode);
            } catch (error) {
                if (isAbortedError(error) || this.#stop.signal.aborted) return;
                // Orkest or the task store was unavailable; the next tick retries from durable state.
                this.#lastError = error instanceof Error ? error.message : String(error);
            }
            try {
                await delay(ctx, POLL_MS);
            } catch {
                return;
            }
        }
    }

    async #tick(
        ctx: Context,
        client: OrkestAfkClient,
        endpoint: OrkestAfkEndpoint,
        mode: MessageMode,
    ): Promise<void> {
        let failedRun = false;
        // Runs this worker already holds, including after its own restart.
        for (const run of await client.active()) {
            if (this.#stop.signal.aborted) return;
            try {
                const held =
                    this.#held.get(run.runId) ??
                    (await this.#reclaim(ctx, client, endpoint, mode, run));
                if (held === undefined || held.ending !== undefined) continue;
                if (run.stopRequestedAt !== null) {
                    held.stopRequested = true;
                    await this.#end(held, "stopped");
                }
                if (held !== undefined && this.#deadlineReached(held))
                    await this.#expireDeadline(held);
            } catch (error) {
                if (isAbortedError(error) || this.#stop.signal.aborted) return;
                failedRun = true;
                this.#lastError = error instanceof Error ? error.message : String(error);
            }
        }
        for (const run of await client.pending()) {
            if (this.#stop.signal.aborted) return;
            if (run.intentId === null || this.#held.has(run.runId)) continue;
            try {
                await this.#start(ctx, client, endpoint, mode, run, run.intentId);
            } catch (error) {
                if (isAbortedError(error) || this.#stop.signal.aborted) return;
                failedRun = true;
                this.#lastError = error instanceof Error ? error.message : String(error);
            }
        }
        const now = Date.now();
        for (const held of this.#held.values()) {
            try {
                if (held.ending !== undefined) continue;
                this.#kickStart(held);
                if (this.#deadlineReached(held)) {
                    await this.#expireDeadline(held);
                    continue;
                }
                if (held.releaseProjectLock !== undefined && !held.releaseProjectLock.isHeld()) {
                    held.lost = true;
                    failedRun = true;
                    this.#lastError = `Project lock lost for ${held.workLabel}.`;
                    await this.#end(held, "failed", "project lock lost");
                    continue;
                }
                if (held.declinedAt !== undefined && now - held.declinedAt > DECLINE_GRACE_MS) {
                    await this.#end(held, "declined");
                    continue;
                }
                if (now - held.lastHeartbeat < HEARTBEAT_MS) continue;
                const result = await client.heartbeat(held.runId, held.fence, LEASE_SECONDS);
                if (result.ok) held.lastHeartbeat = now;
                else if (result.final) await this.#drop(ctx, held);
            } catch (error) {
                if (isAbortedError(error) || this.#stop.signal.aborted) return;
                failedRun = true;
                this.#lastError = error instanceof Error ? error.message : String(error);
            }
        }
        if (!failedRun) this.#lastError = null;
    }

    async #start(
        ctx: Context,
        client: OrkestAfkClient,
        endpoint: OrkestAfkEndpoint,
        mode: MessageMode,
        run: AfkRun,
        intentId: string,
    ): Promise<void> {
        const project = await this.#project(endpoint, run);
        // A container's clone is its own: no other worker shares it, so it takes no project lock.
        const releaseLock =
            project === undefined || this.#singleRun !== undefined
                ? undefined
                : await acquireOrkestAfkProjectLock(project.lockPath);
        if (this.#singleRun !== undefined && project !== undefined) {
            this.#singleRunBase = await gitIn(project.path, "rev-parse", "HEAD");
        }
        let transferred = false;
        try {
            const task = await this.#task(ctx, endpoint, mode, run, project);
            const ack = await client.acknowledge(intentId, task.id);
            if (!ack.ok) {
                if (ack.final) await this.#archive(ctx, task.id);
                return;
            }
            const lease = await client.claim(run.runId, LEASE_SECONDS);
            if (lease === undefined) {
                await this.#archive(ctx, task.id);
                return;
            }
            const attempt = await this.#acquireAttempt(client, run, lease.fence);
            if (attempt.started === false) {
                const held = this.#hold(run, task, lease.fence, project, releaseLock);
                transferred = true;
                await this.#end(held, "failed", "bounded run attempt was already consumed");
                return;
            }
            const held = this.#hold(run, task, lease.fence, project, releaseLock);
            this.#setDeadline(held, attempt.deadlineAt);
            transferred = true;
            if (attempt.deadlineAt !== undefined && attempt.deadlineAt <= Date.now()) {
                await this.#expireDeadline(held);
                return;
            }
            if (this.#hostRun(held)) {
                if (held.project?.hostAllowed !== true) {
                    await this.#end(held, "failed", "host_not_allowed");
                    return;
                }
                this.#beginStart(held, async () => {
                    if (!(await this.#askStart(ctx, held, run))) return;
                    await this.#sendBrief(ctx, held, mode, run);
                    await this.#progress(held, "Started", true);
                });
                return;
            }
            await this.#sendBrief(ctx, held, mode, run);
            await this.#progress(held, "Started", true);
        } finally {
            if (!transferred) await releaseLock?.();
        }
    }

    /**
     * After a restart: a new claim with a higher fence, so the previous process's fence stops
     * counting, then the derived task again. The brief is re-offered under its derived id, which
     * Happy accepts as `existing`; a run that had already started gets one continuation message.
     */
    async #reclaim(
        ctx: Context,
        client: OrkestAfkClient,
        endpoint: OrkestAfkEndpoint,
        mode: MessageMode,
        run: AfkRun,
    ): Promise<HeldRun | undefined> {
        const taskId = afkDerivedId("t", run.runId);
        if (run.ownerJobRef !== null && run.ownerJobRef !== taskId) return undefined;
        const project = await this.#project(endpoint, run);
        const releaseLock =
            project === undefined ? undefined : await acquireOrkestAfkProjectLock(project.lockPath);
        let transferred = false;
        try {
            const existingTask = await this.#tasks.get(ctx, taskId);
            if (existingTask !== undefined && project !== undefined) {
                await this.#assertTaskWorkingDirectory(ctx, existingTask, project);
            }
            const lease = await client.claim(run.runId, LEASE_SECONDS);
            if (lease === undefined) return undefined;
            if (run.stopRequestedAt !== null) {
                const task = await this.#task(ctx, endpoint, mode, run, project);
                const held = this.#hold(run, task, lease.fence, project, releaseLock);
                held.stopRequested = true;
                transferred = true;
                await this.#end(held, "stopped");
                return held;
            }
            const attempt = await this.#acquireAttempt(client, run, lease.fence);
            const task = await this.#task(ctx, endpoint, mode, run, project);
            const held = this.#hold(run, task, lease.fence, project, releaseLock);
            this.#setDeadline(held, attempt.deadlineAt);
            transferred = true;
            if (attempt.started === false) {
                await this.#end(held, "failed", "bounded run attempt was already consumed");
                return held;
            }
            if (attempt.deadlineAt !== undefined && attempt.deadlineAt <= Date.now()) {
                await this.#expireDeadline(held);
                return held;
            }
            const resume = async () => {
                const brief = await this.#sendBrief(ctx, held, mode, run);
                if (brief === "existing") {
                    await this.#send(
                        ctx,
                        held,
                        mode,
                        "This Orkest worker restarted. Any tool call that was in flight when it stopped did not run. Continue the work item from where you stopped; when you are done, reply with a short summary of what you changed.",
                        afkDerivedId("m", `${run.runId}:resume:${lease.fence}`),
                    );
                    await this.#progress(held, "Resumed after a worker restart", true);
                } else {
                    await this.#progress(held, "Started", true);
                }
            };
            if (this.#hostRun(held)) {
                if (held.project?.hostAllowed !== true) {
                    await this.#end(held, "failed", "host_not_allowed");
                    return held;
                }
                // The start card's key is stable for the run and its policy revision: a card answered before the
                // restart comes back with the replayed ask, and nobody is asked twice.
                this.#beginStart(held, async () => {
                    if (!(await this.#askStart(ctx, held, run))) return;
                    await resume();
                });
                return held;
            }
            await resume();
            return held;
        } finally {
            if (!transferred) await releaseLock?.();
        }
    }

    // ---- the start card (GHO-240, Orkest D-85) ---------------------------------------------------------------

    /** A run of a mapped project works directly on this host, so it asks its start card first. */
    #hostRun(held: HeldRun): boolean {
        return (
            this.#singleRun === undefined &&
            held.project !== undefined &&
            held.project.policyRevision !== ""
        );
    }

    #beginStart(held: HeldRun, body: () => Promise<void>): void {
        held.pendingStart = body;
        this.#kickStart(held);
    }

    /** Runs the pending start once at a time; a failure (Orkest away) is retried by the next tick. */
    #kickStart(held: HeldRun): void {
        const body = held.pendingStart;
        if (body === undefined || held.starting !== undefined || held.ending !== undefined) return;
        held.starting = body()
            .then(() => {
                held.pendingStart = undefined;
            })
            .catch((error: unknown) => {
                if (isAbortedError(error) || this.#stop.signal.aborted) return;
                this.#lastError = error instanceof Error ? error.message : String(error);
            })
            .finally(() => {
                held.starting = undefined;
            });
    }

    /** What the start card shows: where the run works, what runs unasked, what still asks, and the container fit. */
    async #startDetail(held: HeldRun, run: AfkRun): Promise<Record<string, unknown>> {
        const project = held.project!;
        let fit: Record<string, unknown>;
        try {
            fit = { ...(await scanContainerFit(project.path)) };
        } catch (error) {
            fit = {
                level: "unknown",
                error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
            };
        }
        let user = "";
        try {
            user = userInfo().username;
        } catch {
            // No user name: the card leaves it out.
        }
        const detail: Record<string, unknown> = {
            place: "host",
            host: hostname(),
            user,
            folder: project.path,
            sandbox:
                process.platform === "win32"
                    ? "Happy's Windows shell sandbox"
                    : "Happy's shell sandbox",
            run: { title: run.title, workLabel: run.workLabel },
            policyRevision: project.policyRevision,
            ...(project.policyRole === undefined ? {} : { policyRole: project.policyRole }),
            runsUnasked: [...project.allowedRules].slice(0, 40),
            denied: [...project.deniedRules].slice(0, 40),
            stillAsks: [
                "Secrets",
                "Paths outside the project folder",
                "dangerouslyDisableSandbox",
                "Protected files: .git, .claude, CLAUDE.md, AGENTS.md and the lock file",
                "Any action the trusted policy does not allow",
            ],
            fit,
            container: { available: null, reason: AFK_CONTAINER_SHOWN_BY_ORKEST },
        };
        // Father keeps at most 16 000 bytes: a long fit report loses its last findings first, never the rest.
        const findings = Array.isArray(fit.findings) ? [...(fit.findings as unknown[])] : [];
        while (
            Buffer.byteLength(JSON.stringify(detail)) > START_DETAIL_LIMIT &&
            findings.length > 0
        ) {
            findings.pop();
            detail.fit = { ...fit, findings: [...findings], truncated: true };
        }
        return detail;
    }

    /**
     * Asks the start card once and waits for it without holding up the owner loop. True when a person chose
     * "Run on the host"; on "Don't run" the run ends declined (`start_declined`) before any brief.
     */
    async #askStart(ctx: Context, held: HeldRun, run: AfkRun): Promise<boolean> {
        const client = this.#client;
        if (client === undefined) throw new Error("The Orkest owner is not running.");
        const project = held.project!;
        const key = `placement:start:${project.policyRevision}`;
        const host = hostname();
        let approval = await client.requestApproval(held.runId, held.fence, {
            key,
            tool: "placement",
            kind: "placement",
            summary: `${run.workLabel} will work directly on ${host}`,
            reason: "An unattended run on the host asks once at its start (Orkest D-85); a container needs no approval.",
            inputSha256: createHash("sha256")
                .update(stableJson({ key, folder: project.path, runId: held.runId }))
                .digest("hex"),
            inputPreview: "",
            detail: await this.#startDetail(held, run),
        });
        if (approval === undefined) return false;
        if (approval.state === "pending") {
            await this.#progress(held, "Waiting for the start card", true);
            // GHO-242 — park the run while a person decides: no lease, no project lock. Father hands it back once the
            // card is answered (on the host: this worker claims it again and finds the answer; in a container: the
            // container place takes it). A Father that cannot park it leaves the run here, waiting as before.
            if (await this.#park(client, held)) return false;
            approval = await this.#awaitAnswer(ctx, client, held, key);
            if (approval === undefined) return false;
        }
        held.approvals.set(key, {
            key,
            tool: "placement",
            state: approval.state,
            answeredBy: approval.answeredBy ?? null,
        });
        if (approval.state === "approved") {
            held.placement = "host";
            held.startApproval = {
                key,
                approvalId: approval.approvalId ?? null,
                policyRevision: project.policyRevision,
                answeredBy: approval.answeredBy ?? null,
                answeredAt: approval.answeredAt ?? null,
            };
            await this.#progress(
                held,
                `Start approved by ${approval.answeredBy ?? "a person"}: working directly on ${host}`,
                true,
            );
            return true;
        }
        held.startDeclined = true;
        held.declinedAt = Date.now();
        await this.#end(held, "declined");
        return false;
    }

    /** GHO-242 — hands a run whose start card waits back to Father (await-start) and lets it go; false when refused. */
    async #park(client: OrkestAfkClient, held: HeldRun): Promise<boolean> {
        let parked = false;
        try {
            parked = await client.awaitStart(held.runId, held.fence);
        } catch (error) {
            if (isAbortedError(error)) throw error;
            parked = false;
        }
        if (!parked) return false;
        held.lost = true;
        this.#held.delete(held.runId);
        await held.releaseProjectLock?.();
        return true;
    }

    async #project(
        endpoint: OrkestAfkEndpoint,
        run: AfkRun,
    ): Promise<OrkestAfkProject | undefined> {
        const projectId = run.projectId ?? undefined;
        if (projectId !== undefined) {
            return await resolveOrkestAfkProject(endpoint.projectsFile, endpoint.tenant, projectId);
        }
        if (endpoint.repo === undefined) return undefined;
        const projectPath = await realpath(endpoint.repo);
        return {
            id: projectPath,
            path: projectPath,
            policyRevision: "",
            allowedRules: [],
            deniedRules: [],
            lockPath: join(projectPath, ".run.lock"),
        };
    }

    #hold(
        run: AfkRun,
        task: TaskRecord,
        fence: number,
        project: OrkestAfkProject | undefined,
        releaseProjectLock: OrkestAfkProjectLockRelease | undefined,
    ): HeldRun {
        const held: HeldRun = {
            runId: run.runId,
            title: run.title,
            workLabel: run.workLabel,
            taskId: task.id,
            agentId: task.agentId,
            directory: project?.path ?? task.path,
            project,
            releaseProjectLock,
            fence,
            lastHeartbeat: Date.now(),
            lastProgress: 0,
            stopRequested: false,
            lost: false,
            ending: undefined,
            receiptPublished: false,
            toolCalls: [],
            approvals: new Map(),
            helpers: new Map(),
            spentApprovals: new Set(),
            turns: 0,
            text: "",
            lastText: "",
            intent: "",
            words: "",
            publishing: Promise.resolve(),
            deadlineExpired: false,
        };
        this.#held.set(run.runId, held);
        return held;
    }

    async #acquireAttempt(
        client: OrkestAfkClient,
        run: AfkRun,
        fence: number,
    ): Promise<{ started: boolean; deadlineAt?: number }> {
        const bounded =
            run.wallSeconds != null ||
            run.maxAttempts != null ||
            run.attemptStartedAt != null ||
            run.deadlineAt != null;
        if (!bounded) return { started: true };
        if (
            run.wallSeconds == null ||
            !Number.isInteger(run.wallSeconds) ||
            run.maxAttempts !== 1 ||
            run.wallSeconds < 1 ||
            run.wallSeconds > 900
        ) {
            throw new Error("Bounded AFK run has invalid limits.");
        }
        // A consumed attempt in the feed is never continued, even if an old API mishandles POST.
        if (run.attemptStartedAt != null) {
            return { started: false };
        }
        const requestStartedAt = Date.now();
        const result = await client.acquireAttempt(run.runId, fence);
        if (!result.started) return { started: false };
        const deadline = Date.parse(result.deadlineAt ?? "");
        if (!Number.isFinite(deadline))
            throw new Error("Bounded AFK attempt returned no valid deadline.");
        return {
            started: true,
            deadlineAt: Math.min(deadline, requestStartedAt + run.wallSeconds * 1_000),
        };
    }

    #setDeadline(held: HeldRun, deadlineAt: number | undefined): void {
        if (deadlineAt === undefined) return;
        held.deadlineAt = deadlineAt;
        const remaining = Math.max(0, deadlineAt - Date.now());
        held.deadlineTimer = setTimeout(() => {
            void this.#expireDeadline(held);
        }, remaining);
        held.deadlineTimer.unref?.();
    }

    #deadlineReached(held: HeldRun): boolean {
        if (held.deadlineAt !== undefined && Date.now() >= held.deadlineAt)
            held.deadlineExpired = true;
        return held.deadlineExpired;
    }

    async #expireDeadline(held: HeldRun): Promise<void> {
        if (held.deadlineStop !== undefined) return await held.deadlineStop;
        held.deadlineExpired = true;
        held.deadlineStop = (async () => {
            const ctx = this.#root;
            if (ctx !== undefined) {
                try {
                    await this.#agents?.abort(ctx, held.agentId);
                } catch {
                    /* already settled */
                }
            }
            await this.#end(held, "failed", "bounded run deadline exceeded");
        })();
        await held.deadlineStop;
    }

    /** The run's task, created once: identities derived from the run make a repeat find it. */
    async #task(
        ctx: Context,
        endpoint: OrkestAfkEndpoint,
        mode: MessageMode,
        run: AfkRun,
        project: OrkestAfkProject | undefined,
    ): Promise<TaskRecord> {
        const task = await this.#tasks.create(ctx, {
            id: afkDerivedId("t", run.runId),
            workspaceId: afkDerivedId("w", run.runId),
            agentId: afkDerivedId("a", run.runId),
            name: run.title.slice(0, 120),
            folderName: afkFolderName(run.runId),
            mode,
            ...(run.projectId == null ? {} : { projectId: run.projectId }),
            ...(project === undefined ? {} : { workingDirectory: project.path }),
        });
        if (project === undefined) await this.#prepareWorkDirectory(endpoint, task);
        if (project !== undefined) await this.#assertTaskWorkingDirectory(ctx, task, project);
        return task;
    }

    async #assertTaskWorkingDirectory(
        ctx: Context,
        task: TaskRecord,
        project: OrkestAfkProject,
    ): Promise<void> {
        const config = await this.#agents?.config(ctx, task.agentId);
        const workingDirectory = config?.environment?.workingDirectory;
        if (typeof workingDirectory !== "string") {
            throw new Error("The bound project task has no recorded working directory.");
        }
        const actual = await realpath(workingDirectory).catch(() => "");
        const matches =
            actual !== "" &&
            (process.platform === "win32"
                ? resolve(actual).toLowerCase() === resolve(project.path).toLowerCase()
                : resolve(actual) === resolve(project.path));
        if (!matches) {
            throw new Error("The existing task is bound to a different project directory.");
        }
    }

    /**
     * The run's work directory is its task folder. With `ORKEST_AFK_WORK_ROOT` that folder links to
     * `<root>/<folder>`; with `ORKEST_AFK_REPO` the directory is a detached `git worktree` of it.
     * Both steps are idempotent, so a reclaim after a restart leaves an existing directory alone.
     */
    async #prepareWorkDirectory(endpoint: OrkestAfkEndpoint, task: TaskRecord): Promise<void> {
        let directory = task.path;
        if (endpoint.workRoot !== undefined) {
            directory = join(endpoint.workRoot, task.folderName);
            await mkdir(directory, { recursive: true });
            const existing = await lstat(task.path).catch(() => undefined);
            if (existing === undefined || !existing.isSymbolicLink()) {
                // The folder Happy made is still empty; it becomes a link to the run directory.
                if (existing !== undefined) await rmdir(task.path);
                await symlink(directory, task.path, "junction");
            }
        }
        if (endpoint.repo !== undefined && !existsSync(join(directory, ".git"))) {
            await execFileAsync(
                "git",
                ["-C", endpoint.repo, "worktree", "add", "--detach", directory],
                {
                    timeout: 120_000,
                    windowsHide: true,
                },
            );
        }
    }

    async #sendBrief(
        ctx: Context,
        held: HeldRun,
        mode: MessageMode,
        run: AfkRun,
    ): Promise<"created" | "existing"> {
        const heading = run.title.startsWith(run.workLabel)
            ? run.title
            : `${run.workLabel}: ${run.title}`;
        const text = [
            `Orkest work item ${heading}`,
            run.brief,
            run.projectId == null
                ? "You are working unattended in this task's folder. Reading files inside this task's folder runs directly; every other action, reading elsewhere included, waits for a person to approve it in Orkest, and a declined action must not be retried or worked around. When you are done, reply with a short summary of what you changed."
                : `${held.startApproval === undefined ? "You are working unattended in this project's folder." : `You are working unattended directly on this host (${hostname()}), in this project's folder; ${held.startApproval.answeredBy ?? "a person"} approved that at the start of this run.`} Actions the project's trusted policy allows inside this folder run directly; every other action, anything outside this folder included, waits for a person to approve it in Orkest, and a declined action must not be retried or worked around. When you are done, reply with a short summary of what you changed.`,
        ]
            .filter((part) => part.trim().length > 0)
            .join("\n\n")
            .slice(0, 100_000);
        return await this.#send(ctx, held, mode, text, afkDerivedId("m", run.runId));
    }

    async #send(
        ctx: Context,
        held: HeldRun,
        mode: MessageMode,
        text: string,
        id: string,
    ): Promise<"created" | "existing"> {
        const agents = this.#agents;
        if (agents === undefined) throw new Error("The agent system is not ready.");
        if (this.#deadlineReached(held)) {
            void this.#expireDeadline(held);
            throw new Error("The bounded run deadline passed before message dispatch.");
        }
        const sendCtx =
            held.deadlineAt === undefined
                ? ctx
                : withLifetime(
                      ctx,
                      AbortSignal.any([
                          ...(ctx.lifetime === undefined ? [] : [ctx.lifetime]),
                          this.#stop.signal,
                          AbortSignal.timeout(Math.max(1, held.deadlineAt - Date.now())),
                      ]),
                  );
        const acceptance = await agents.send(
            sendCtx,
            held.agentId,
            { role: "user", content: [{ type: "text", text }] },
            {
                id,
                metadata: USER_MESSAGE_ORIGIN_METADATA,
                provider: mode.providerId,
                model: mode.modelId,
                effort: mode.effort as SessionReasoningEffort,
                permissionMode: mode.permissionMode,
            },
        );
        return acceptance.accepted;
    }

    // ---- tool policy ----------------------------------------------------------------------

    async #beforeToolCall(
        ctx: Context,
        scope: AgentModuleScope,
        call: AgentBaseToolCall,
    ): Promise<AgentBaseToolCallDecision | undefined> {
        const byHelper = this.#byHelper(scope.agent.id);
        const helper = byHelper?.helper;
        const held = byHelper?.held ?? this.#byAgent(scope.agent.id);
        if (held === undefined) return await this.#unheld(ctx, scope.agent.id);
        const tool = call.tool.name;
        const inputSha256 = createHash("sha256").update(stableJson(call.arguments)).digest("hex");
        const record = (decision: ToolCallRecord["decision"]): void => {
            held.toolCalls.push({
                tool,
                inputSha256,
                decision,
                ...(helper === undefined ? {} : { helper: helper.description }),
            });
            if (helper !== undefined) helper.toolCalls += 1;
        };
        // What the agent said before this call belongs to this call only.
        const intent = held.intent;
        held.intent = "";
        if (helper?.outcome !== undefined) {
            return refusal("This helper has already ended; the action did not run. Stop.");
        }
        if (this.#deadlineReached(held)) {
            void this.#expireDeadline(held);
            return refusal("The bounded run deadline has passed. This action did not run.");
        }
        if (held.ending !== undefined || held.lost || held.stopRequested) {
            return refusal("This Orkest run has ended; the action did not run. Stop.");
        }
        if (held.declinedAt !== undefined) {
            return refusal(
                "A person already declined an action in this run; nothing else runs. Stop.",
            );
        }
        if (held.releaseProjectLock !== undefined && !held.releaseProjectLock.isHeld()) {
            held.lost = true;
            await this.#end(held, "failed", "project lock lost");
            return refusal("The assigned project lock was lost. This action did not run.");
        }
        const pathScope =
            held.project === undefined
                ? undefined
                : await projectPathsResolveInside(held.project.path, tool, call.arguments);
        const pathCandidates = pathScope?.paths.map((candidate) => {
            return relative(held.project!.path, candidate).replaceAll("\\", "/");
        });
        const writesProtectedPath =
            (tool === "Write" || tool === "Edit") &&
            pathCandidates?.some(projectPathIsProtected) === true;
        if (writesProtectedPath) {
            record("denied");
            return refusal("Project control files cannot be changed by an AFK run.");
        }
        const explicitlyDenied =
            held.project !== undefined &&
            (projectRuleDecision(held.project.deniedRules, tool) ||
                pathCandidates?.some((candidate) =>
                    projectRuleDecision(held.project!.deniedRules, tool, candidate),
                ) === true ||
                held.project.deniedRules.some((rule) => {
                    if (!rule.startsWith(`${tool}(`)) return false;
                    const supportedPathRule = [
                        "Read",
                        "Glob",
                        "Grep",
                        "ReadMediaFile",
                        "read_file",
                        "list_dir",
                        "grep",
                        "Write",
                        "Edit",
                    ].includes(tool);
                    return (
                        !supportedPathRule ||
                        (pathScope?.inside === false && rule === `${tool}(//**)`)
                    );
                }));
        if (explicitlyDenied) {
            record("denied");
            return refusal("The trusted project settings deny this action. It did not run.");
        }
        // GHO-242 (D-86) — in a container the box is the sandbox: past the deny rules, nothing asks a person.
        if (this.#singleRun !== undefined) {
            record("ran");
            const line = afkProgressLine(tool, call.arguments);
            if (helper !== undefined)
                await this.#progress(
                    held,
                    afkChatLine(`Helper “${helper.description}” — ${line}`),
                    true,
                );
            // Starting a helper says so itself, once it has started.
            else if (tool !== "Agent") await this.#progress(held, line, true);
            return { type: "run" };
        }
        const allowlisted =
            held.project !== undefined &&
            projectRuleDecision(held.project.allowedRules, tool) &&
            pathScope?.inside === true;
        const allowedByPath =
            held.project !== undefined &&
            pathScope?.inside === true &&
            (pathCandidates?.length ?? 0) > 0 &&
            pathCandidates!.every((candidate) =>
                projectRuleDecision(held.project!.allowedRules, tool, candidate),
            );
        if (AFK_HARMLESS_TOOLS.has(tool)) {
            record("ran");
            await this.#progress(held, afkProgressLine(tool, call.arguments), true);
            return { type: "run" };
        }
        // GHO-241 — a read inside the project runs unasked unless a deny rule names it (above) or it is a secret.
        const readsSecret =
            pathCandidates?.some(afkSecretPath) === true ||
            afkNamedPaths(call.arguments).some(afkSecretPath);
        if (
            AFK_READ_ONLY_TOOLS.has(tool) &&
            !readsSecret &&
            // A mapped project's scope is resolved through real paths (Windows short names included); a task folder's
            // by its own lexical check.
            (held.project === undefined
                ? afkReadStaysInside(tool, held.directory, call.arguments)
                : pathScope?.inside === true)
        ) {
            record("ran");
            await this.#progress(held, afkProgressLine(tool, call.arguments), true);
            return { type: "run" };
        }
        const dangerousWrite =
            call.arguments !== null &&
            typeof call.arguments === "object" &&
            (call.arguments as Record<string, unknown>).dangerouslyDisableSandbox === true;
        // GHO-241 — a read-only git command in the run's own folder (status, diff, log, show).
        const shellArgument = AFK_ANY_SHELL.get(tool);
        if (
            shellArgument !== undefined &&
            !dangerousWrite &&
            typeof (call.arguments as Record<string, unknown> | null)?.[shellArgument] ===
                "string" &&
            afkReadOnlyGit((call.arguments as Record<string, string>)[shellArgument]!) &&
            (await shellStaysInProject(held.project?.path ?? held.directory, call.arguments))
        ) {
            record("ran");
            await this.#progress(held, afkProgressLine(tool, call.arguments), true);
            return { type: "run" };
        }
        if (
            (tool === "Write" || tool === "Edit") &&
            !dangerousWrite &&
            (allowlisted || allowedByPath)
        ) {
            record("ran");
            await this.#progress(held, afkProgressLine(tool, call.arguments), true);
            return { type: "run" };
        }
        if (
            AFK_SHELL_TOOLS.has(tool) &&
            held.project !== undefined &&
            // GHO-240 (D-85): a bare shell rule counts only after the start card, for the revision it approved.
            held.startApproval?.policyRevision === held.project.policyRevision &&
            !dangerousWrite &&
            projectRuleDecision(held.project.allowedRules, tool) &&
            (await shellStaysInProject(held.project.path, call.arguments))
        ) {
            record("ran");
            await this.#progress(held, afkProgressLine(tool, call.arguments), true);
            return { type: "run" };
        }
        const client = this.#client;
        if (client === undefined)
            return refusal("The Orkest owner is not running; the action did not run.");
        // GHO-241.6 — the same call again is a new ask: an approval is spent by the one call it let through.
        const baseKey = `${tool}:${inputSha256.slice(0, 32)}`;
        let key = baseKey;
        for (let repeat = 2; held.spentApprovals.has(key); repeat++) key = `${baseKey}#${repeat}`;
        // GHO-241 — one plain line, and the agent's own words as the reason; the exact call stays in inputPreview.
        const summary = afkAskSummary(held.workLabel, tool, call.arguments);
        let approval = await client.requestApproval(held.runId, held.fence, {
            key,
            tool,
            summary,
            reason: afkOwnWords(intent),
            inputSha256,
            inputPreview: stableJson(call.arguments).slice(0, PREVIEW_LIMIT),
        });
        if (approval === undefined) {
            return refusal(
                "This Orkest run is no longer held by this worker; the action did not run. Stop.",
            );
        }
        if (approval.state === "pending") {
            await this.#progress(held, `Waiting for approval: ${tool}`, true);
            approval = await this.#awaitAnswer(ctx, client, held, key);
            if (approval === undefined) {
                return refusal(
                    "The run stopped before a person answered; the action did not run. Stop.",
                );
            }
        }
        held.approvals.set(key, {
            key,
            tool,
            state: approval.state,
            answeredBy: approval.answeredBy ?? null,
        });
        if (approval.state === "approved") {
            if (this.#deadlineReached(held)) {
                void this.#expireDeadline(held);
                return refusal("The bounded run deadline has passed. This action did not run.");
            }
            const approvedPathScope =
                held.project === undefined
                    ? undefined
                    : await projectPathsResolveInside(held.project.path, tool, call.arguments);
            const approvedPathCandidates = approvedPathScope?.paths.map((candidate) =>
                relative(held.project!.path, candidate).replaceAll("\\", "/"),
            );
            // GHO-241.6 — operator 2026-12-10: "approval actually let that one action through". The person saw this
            // exact call, so it runs even outside the confinement. A path that reads as inside the project but
            // resolves outside it (a junction escape) was not what the card showed, so it stays refused.
            const hidesEscape =
                held.project !== undefined &&
                approvedPathScope !== undefined &&
                approvedPathScope.paths.length > 0 &&
                !approvedPathScope.inside &&
                afkReadStaysInside(tool, held.project.path, call.arguments);
            const deniedAfterApproval =
                held.project !== undefined &&
                (projectRuleDecision(held.project.deniedRules, tool) ||
                    approvedPathCandidates?.some((candidate) =>
                        projectRuleDecision(held.project!.deniedRules, tool, candidate),
                    ) === true ||
                    (approvedPathScope?.inside === false &&
                        held.project.deniedRules.some((rule) => rule.startsWith(`${tool}(`))));
            if (held.releaseProjectLock !== undefined && !held.releaseProjectLock.isHeld()) {
                held.lost = true;
                await this.#end(held, "failed", "project lock lost");
                return refusal("The assigned project lock was lost. This action did not run.");
            }
            if (
                this.#deadlineReached(held) ||
                (held.project !== undefined &&
                    (deniedAfterApproval ||
                        hidesEscape ||
                        ((tool === "Write" || tool === "Edit") &&
                            approvedPathCandidates?.some(projectPathIsProtected) === true)))
            ) {
                record("denied");
                await this.#progress(
                    held,
                    `Blocked outside the supported project scope: ${tool}`,
                    true,
                );
                return refusal(
                    "This approved action cannot be safely confined to the assigned project. It did not run.",
                );
            }
            held.spentApprovals.add(key);
            record("approved");
            await this.#progress(held, `Approved: ${tool}`, true);
            return { type: "run" };
        }
        record("denied");
        // The model reads the refusal; the run ends declined once its loop settles.
        held.declinedAt = Date.now();
        await this.#progress(held, `Declined: ${tool}`, true);
        return refusal(
            "A person declined this action in Orkest, so it did not run. Do not retry it or work around it. Stop.",
        );
    }

    async #awaitAnswer(
        ctx: Context,
        client: OrkestAfkClient,
        held: HeldRun,
        key: string,
    ): Promise<AfkApproval | undefined> {
        const lifetime =
            ctx.lifetime === undefined
                ? this.#stop.signal
                : AbortSignal.any([ctx.lifetime, this.#stop.signal]);
        const waitCtx = withLifetime(ctx, lifetime);
        for (;;) {
            if (
                this.#deadlineReached(held) ||
                held.lost ||
                held.stopRequested ||
                held.ending !== undefined ||
                lifetime.aborted
            ) {
                return undefined;
            }
            await delay(waitCtx, APPROVAL_POLL_MS);
            if (
                this.#deadlineReached(held) ||
                held.lost ||
                held.stopRequested ||
                held.ending !== undefined
            )
                return undefined;
            let approval: AfkApproval | undefined;
            try {
                approval = await client.approval(held.runId, key);
            } catch (error) {
                if (isAbortedError(error) || lifetime.aborted) throw error;
                continue;
            }
            if (approval === undefined) return undefined;
            if (approval.state !== "pending") return approval;
        }
    }

    /** A call from an AFK task this worker does not hold (yet) never runs. */
    async #unheld(ctx: Context, agentId: string): Promise<AgentBaseToolCallDecision | undefined> {
        if (this.#status !== "running") return undefined;
        // GHO-254 — a container holds one run: an agent that is neither its own nor its helper has no rules to pass.
        if (this.#singleRun !== undefined) {
            return refusal("This agent belongs to no Orkest run; the action did not run. Stop.");
        }
        let task: TaskRecord | undefined;
        try {
            task = await this.#tasks.forAgent(ctx, agentId);
        } catch {
            return undefined;
        }
        if (task === undefined || !task.folderName.startsWith(AFK_FOLDER_PREFIX)) return undefined;
        return refusal("This Orkest run is not held by this worker; the action did not run. Stop.");
    }

    // ---- helpers (GHO-254) ------------------------------------------------------------------

    /**
     * The `Agent` tool, for the own agent of a container run on the Claude Code engine. Host runs and attended chats
     * keep none, and neither does a helper: helpers do not start helpers.
     */
    #helperTools(scope: AgentModuleScope): readonly AnyAgentTool[] {
        if (this.#singleRun === undefined || scope.agent.providerKind !== "claude") return [];
        const held = this.#byAgent(scope.agent.id);
        if (held === undefined) return [];
        const { provider, effort, permissionMode } = scope.agent;
        return [
            afkHelperTool((ctx, input, callId) =>
                this.#runHelper(ctx, held, input, callId, { provider, effort, permissionMode }),
            ),
        ];
    }

    /** One helper from start to answer. It ends with the call: an aborted call takes its helper along. */
    async #runHelper(
        ctx: Context,
        held: HeldRun,
        input: AfkHelperInput,
        agentId: string,
        mode: Pick<AgentModuleScope["agent"], "provider" | "effort" | "permissionMode">,
    ): Promise<string> {
        const agents = this.#agents;
        if (agents === undefined) throw new Error("The agent system is not ready.");
        if (held.ending !== undefined || held.lost || held.stopRequested || held.deadlineExpired)
            throw new Error("This Orkest run has ended; no helper started. Stop.");
        const working = [...held.helpers.values()].filter(({ outcome }) => outcome === undefined);
        if (working.length >= AFK_HELPER_LIMIT) {
            throw new Error(
                `${String(AFK_HELPER_LIMIT)} helpers are already working, so this one did not start. Call Agent again once one has answered.`,
            );
        }
        let settle: AfkHelper["settle"] = () => undefined;
        const settled = new Promise<string | undefined>((resolve) => {
            settle = resolve;
        });
        const helper: AfkHelper = {
            agentId,
            description: input.description.replace(/\s+/g, " ").trim().slice(0, 80) || "Helper",
            model: afkHelperTier(input.model),
            startedAt: Date.now(),
            toolCalls: 0,
            turns: 0,
            text: "",
            lastText: "",
            words: "",
            lastWords: "",
            settle,
        };
        // Before the agent exists, so none of its calls can arrive unknown.
        held.helpers.set(agentId, helper);
        const onAbort = (): void => {
            void this.#endHelper(held, helper, "stopped");
        };
        ctx.lifetime?.addEventListener("abort", onAbort, { once: true });
        try {
            const parent = await agents.config(ctx, held.agentId);
            await agents.create(
                ctx,
                {
                    ...(parent?.environment === undefined
                        ? {}
                        : { environment: parent.environment }),
                    ...(parent?.modules === undefined ? {} : { modules: parent.modules }),
                    // The call below returns the answer; a settlement report would steer the run with it again.
                    metadata: {
                        ...this.#collaboration.unreportedAgentMetadata(),
                        title: helper.description,
                    },
                },
                { id: agentId, parent: held.agentId },
            );
            const heading = held.title.startsWith(held.workLabel)
                ? held.title
                : `${held.workLabel}: ${held.title}`;
            await agents.send(
                ctx,
                agentId,
                {
                    role: "user",
                    content: [{ type: "text", text: afkHelperPrompt(heading, input.prompt) }],
                },
                {
                    metadata: senderAgentIdMetadata(held.agentId),
                    provider: mode.provider,
                    model: helper.model,
                    ...(mode.effort === undefined ? {} : { effort: mode.effort }),
                    permissionMode: mode.permissionMode,
                },
            );
            await this.#progress(
                held,
                afkChatLine(`Helper started (${helper.model}): ${helper.description}`),
                true,
            );
            const error = await settled;
            if (helper.outcome === "stopped")
                throw new Error("The helper was stopped before it finished.");
            if (error !== undefined) throw new Error(`The helper failed: ${error}`);
            const says = afkSaysLine(
                `Helper says (${helper.description}): `,
                helper.lastWords || helper.words,
            );
            if (says !== undefined) await this.#progress(held, says, true);
            await this.#endHelper(held, helper, "finished");
            const answer = (helper.lastText || helper.text).trim();
            return answer.length > 0 ? answer : "The helper finished without a final message.";
        } catch (error) {
            await this.#endHelper(held, helper, "failed");
            throw error;
        } finally {
            ctx.lifetime?.removeEventListener("abort", onAbort);
        }
    }

    /** Ends one helper once: whatever it still runs is stopped, and the chat says how it ended. */
    async #endHelper(
        held: HeldRun,
        helper: AfkHelper,
        outcome: NonNullable<AfkHelper["outcome"]>,
    ): Promise<void> {
        if (helper.outcome !== undefined) return;
        helper.outcome = outcome;
        helper.endedAt = Date.now();
        const ctx = this.#root;
        if (ctx !== undefined) {
            try {
                // Its processes too: a helper leaves nothing running behind its answer.
                await this.#abort.abort(ctx, helper.agentId);
            } catch (error) {
                if (!isAbortedError(error))
                    this.#lastError = error instanceof Error ? error.message : String(error);
            }
        }
        helper.settle(undefined);
        const calls = `${String(helper.toolCalls)} ${helper.toolCalls === 1 ? "call" : "calls"}`;
        await this.#progress(
            held,
            afkChatLine(
                `Helper ${outcome} (${helper.model}, ${calls}, ${String(afkHelperSeconds(helper))} s): ${helper.description}`,
            ),
            true,
        );
    }

    // ---- ending ---------------------------------------------------------------------------

    /** Receipt first, then completion. Idempotent per run; a failure is retried by a later call. */
    #end(held: HeldRun, outcome: Outcome, error?: string): Promise<void> {
        if (held.ending !== undefined) return held.ending;
        const ending = this.#finish(held, outcome, error).catch((failure: unknown) => {
            this.#lastError = failure instanceof Error ? failure.message : String(failure);
            // Leave the run held so the next tick can end it again.
            held.ending = undefined;
        });
        held.ending = ending;
        return ending;
    }

    async #finish(held: HeldRun, outcome: Outcome, error: string | undefined): Promise<void> {
        if (held.deadlineTimer !== undefined) clearTimeout(held.deadlineTimer);
        const client = this.#client;
        const ctx = this.#root;
        if (client === undefined || ctx === undefined) return;
        await Promise.all(
            [...held.helpers.values()].map((helper) => this.#endHelper(held, helper, "stopped")),
        );
        if (outcome === "declined" || outcome === "stopped") await this.#archive(ctx, held.taskId);
        await this.#progress(
            held,
            outcome === "proposed"
                ? "Finished; proposed for review"
                : outcome === "declined"
                  ? held.startDeclined === true
                      ? "Ended: a person chose not to run it on the host"
                      : "Ended: a person declined an action"
                  : outcome === "stopped"
                    ? "Stopped by a person"
                    : "Failed",
            true,
        );
        if (!held.receiptPublished) {
            const published = await client.receipt(
                held.runId,
                held.fence,
                this.#receipt(held, outcome),
            );
            if (!published.ok && published.final) return this.#forget(ctx, held);
            held.receiptPublished = true;
        }
        const completion: AfkCompletion =
            outcome === "proposed"
                ? { kind: "proposed" }
                : outcome === "declined"
                  ? {
                        kind: "declined",
                        reason: held.startDeclined === true ? "start_declined" : "approval_denied",
                    }
                  : outcome === "stopped"
                    ? { kind: "declined", reason: "stopped_by_person" }
                    : { kind: "failed", reason: (error ?? "failed").slice(0, 200) };
        await client.complete(held.runId, held.fence, completion);
        this.#held.delete(held.runId);
        await held.releaseProjectLock?.();
        if (this.#singleRun !== undefined) await this.#endSingleRun(held, outcome, error);
    }

    /**
     * GHO-242 (D-86) — the end of a container run: work the agent left uncommitted becomes one commit on the clone, the
     * result goes next to the run file for the launcher, and the process ends (the container stops with it).
     */
    async #endSingleRun(held: HeldRun, outcome: Outcome, error: string | undefined): Promise<void> {
        const client = this.#singleRun!;
        let head: string | null = null;
        const path = held.project?.path;
        if (path !== undefined) {
            await gitIn(path, "add", "-A");
            if ((await gitIn(path, "status", "--porcelain")) !== "") {
                await gitIn(
                    path,
                    "-c",
                    "user.name=Orkest",
                    "-c",
                    "user.email=orkest@localhost.invalid",
                    "commit",
                    "-qm",
                    `${held.workLabel}: work left uncommitted when the run ended`,
                );
            }
            head = await gitIn(path, "rev-parse", "HEAD");
        }
        await client.writeResult({
            runId: held.runId,
            outcome,
            reason: error ?? null,
            base: this.#singleRunBase,
            head,
        });
        process.exit(0);
    }

    #receipt(held: HeldRun, outcome: Outcome): Record<string, unknown> {
        return {
            runId: held.runId,
            title: held.title,
            workLabel: held.workLabel,
            outcome,
            summary: (held.lastText || held.text).slice(0, SUMMARY_LIMIT),
            toolCalls: held.toolCalls.map((call) => ({ ...call })),
            approvals: [...held.approvals.values()].map((approval) => ({ ...approval })),
            turns: held.turns,
            ...(this.#singleRun !== undefined
                ? {
                      placement: "container",
                      helpers: [...held.helpers.values()].map(afkHelperReceipt),
                  }
                : held.placement === undefined
                  ? {}
                  : {
                        placement: held.placement,
                        host: hostname(),
                        startApproval: { ...held.startApproval },
                    }),
        };
    }

    async #drop(ctx: Context, held: HeldRun): Promise<void> {
        held.lost = true;
        await this.#archive(ctx, held.taskId);
        this.#held.delete(held.runId);
        await held.releaseProjectLock?.();
    }

    async #forget(ctx: Context, held: HeldRun): Promise<void> {
        await this.#drop(ctx, held);
    }

    async #archive(ctx: Context, taskId: string): Promise<void> {
        const task = await this.#tasks.get(ctx, taskId);
        if (task === undefined || task.status === "archived") return;
        await this.#tasks.archive(ctx, taskId, task.version);
    }

    // ---- observation ----------------------------------------------------------------------

    #observe(agentId: string, event: SessionEvent): void {
        const helper = this.#byHelper(agentId)?.helper;
        if (helper !== undefined) {
            if (event.type === "text_start") {
                helper.text = "";
                helper.words = "";
            } else if (event.type === "text_delta") {
                helper.text = tail(helper.text + event.delta, AFK_HELPER_ANSWER_LIMIT);
                helper.words = grow(helper.words, event.delta);
            } else if (event.type === "text_end" && helper.text.trim().length > 0) {
                helper.lastText = helper.text;
                helper.lastWords = helper.words;
            }
            return;
        }
        const held = this.#byAgent(agentId);
        if (held === undefined) return;
        if (event.type === "text_start") {
            held.text = "";
            held.words = "";
        } else if (event.type === "text_delta") {
            held.text = tail(held.text + event.delta, SUMMARY_LIMIT);
            held.words = grow(held.words, event.delta);
        } else if (event.type === "text_end" && held.text.trim().length > 0) {
            held.lastText = held.text;
            held.intent = held.text;
            // Not awaited: the stream goes on, and the next call's line waits its turn behind this one.
            const says = afkSaysLine("Says: ", held.words);
            if (says !== undefined) void this.#progress(held, says, true);
        }
    }

    /**
     * One progress line, after every line before it; ordinary lines at most every five seconds. Never throws, and waits
     * for Orkest at most PROGRESS_WAIT_MS.
     */
    async #progress(held: HeldRun, text: string, always = false): Promise<void> {
        const client = this.#client;
        if (client === undefined) return;
        const now = Date.now();
        if (!always && now - held.lastProgress < PROGRESS_MS) return;
        held.lastProgress = now;
        const sent = held.publishing.then(async () => {
            if (held.lost) return;
            try {
                const result = await client.progress(held.runId, held.fence, text);
                if (!result.ok && result.final) held.lost = true;
            } catch {
                // Progress is display-only.
            }
        });
        held.publishing = sent;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waited = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, PROGRESS_WAIT_MS);
        });
        await Promise.race([sent, waited]);
        clearTimeout(timer);
    }

    #byAgent(agentId: string): HeldRun | undefined {
        for (const held of this.#held.values()) if (held.agentId === agentId) return held;
        return undefined;
    }

    #byHelper(agentId: string): { held: HeldRun; helper: AfkHelper } | undefined {
        for (const held of this.#held.values()) {
            const helper = held.helpers.get(agentId);
            if (helper !== undefined) return { held, helper };
        }
        return undefined;
    }
}

const AFK_FOLDER_PREFIX = "orkest_afk_";

function refusal(text: string): AgentBaseToolCallDecision {
    return { type: "answer", content: [{ type: "text", text }], isError: true };
}

/** JSON with object keys sorted, so the same arguments always hash the same. */
export function stableJson(value: unknown): string {
    const stable = (item: unknown): unknown => {
        if (Array.isArray(item)) return item.map(stable);
        if (item !== null && typeof item === "object") {
            const record = item as Record<string, unknown>;
            return Object.fromEntries(
                Object.keys(record)
                    .sort()
                    .map((key) => [key, stable(record[key])]),
            );
        }
        return item;
    };
    return JSON.stringify(stable(value)) ?? "null";
}

/** A stable Happy identity for one AFK run, salted apart from the attended owner's identities. */
export function afkDerivedId(kind: "t" | "w" | "a" | "m", seed: string): string {
    return `k${kind}${createHash("sha256").update(`orkest-afk:${kind}:${seed}`).digest("hex").slice(0, 24)}`;
}

/** The run's task folder name: recognisable as an AFK run, stable across restarts. */
export function afkFolderName(runId: string): string {
    return `${AFK_FOLDER_PREFIX}${createHash("sha256").update(`orkest-afk:f:${runId}`).digest("hex").slice(0, 24)}`;
}

/**
 * True when a shell call asks for no secret bundle and names no working directory outside the
 * project (Happy's own shells always start in the project; other vendors may name one). The command
 * line itself is not inspected: allowing a shell trusts it in full, but never with secrets.
 */
async function shellStaysInProject(projectPath: string, args: unknown): Promise<boolean> {
    if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
    const record = args as Record<string, unknown>;
    const secrets = record.secrets;
    if (secrets !== undefined && secrets !== null) {
        if (!Array.isArray(secrets) || secrets.length > 0) return false;
    }
    for (const key of AFK_SHELL_DIRECTORY_ARGUMENTS) {
        const value = record[key];
        if (value === undefined || value === null) continue;
        const scope = await projectPathsResolveInside(projectPath, "Bash", { directory: value });
        if (!scope.inside) return false;
    }
    return true;
}

/** Every string a call names as a path, whatever the vendor calls the argument. */
function afkNamedPaths(args: unknown): string[] {
    if (args === null || typeof args !== "object" || Array.isArray(args)) return [];
    const out: string[] = [];
    for (const [name, value] of Object.entries(args as Record<string, unknown>)) {
        if (!AFK_PATH_ARGUMENTS.has(name)) continue;
        for (const item of Array.isArray(value) ? value : [value])
            if (typeof item === "string") out.push(item);
    }
    return out;
}
