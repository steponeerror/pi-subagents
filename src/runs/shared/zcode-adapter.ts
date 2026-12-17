/**
 * Native adapter for the ZCode CLI (`stream-json` mode). This module owns the
 * ZCode-specific launch surface: the temporary driver worker profile, the
 * temporary provider-config file, the tool whitelist mapping (P1), the
 * `<subagent_context_rules>` prompt footer (P2), the usage-budget guard (P3),
 * and the Pi-thinking-level to `reasoningLevel` mapping (P4).
 *
 * Wiring into `runExternalCli` / `subagent-runner.ts` lives in the dispatch
 * layer (see the adapter brief §2.2); the parser's extra hooks
 * (`isEphemeralDeltaLine`, `shouldLogLine`, `parseStderr`,
 * `getImmediateAbortTerminal`) are consumed there.
 */
import * as crypto from "node:crypto";
import { followUpRequestRunId, followUpRequestStableJson } from "./follow-up-request.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { splitKnownThinkingSuffix, THINKING_LEVELS, type ThinkingLevel } from "../../shared/model-info.ts";

/** `splitKnownThinkingSuffix` returns "" when no level suffix is present; normalize that to undefined. */
function suffixLevel(suffix: string): string | undefined {
	return suffix ? suffix.slice(1) : undefined;
}
import { assertThinkingWithinCeiling } from "../../shared/thinking-ceiling.ts";
import { checkModelScope, type ResolvedModelScope } from "./model-scope.ts";
import type { ExternalCliParser, ExternalCliParserProgress, ExternalCliParserTerminal } from "./external-cli-runner.ts";
import { parseExternalCliJsonlEvent } from "./external-cli-runner.ts";
import type { ExternalCliPreflightSpec } from "./external-cli-preflight.ts";
import { toolBudgetUnsupportedError, type ZCodeCompactionSummary, type ZCodeExecutionStrategy, type ZCodeHandoffRecord, type ZCodeTranslatorCallbacks, type ZCodeUsageBudget, type ZCodeUsageSummary } from "./zcode-event-translator.ts";
import { createZCodeEventTranslator } from "./zcode-event-translator.ts";

const MAX_EVENT_TYPE_LENGTH = 128;
/** ZCode --attach kicks in above this; the retired wrapper used the same value. */
const PROMPT_INLINE_LIMIT_BYTES = 102_400;
const WORKER_PROFILE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

export const ZCODE_ADAPTER_ID = "zcode" as const;
export const ZCODE_WRITER_ADAPTER_ID = "zcode-writer" as const;
export type ZCodeAdapterId = typeof ZCODE_ADAPTER_ID | typeof ZCODE_WRITER_ADAPTER_ID;

/** True for the two code-owned adapters that launch the ZCode CLI. */
export function isZCodeAdapterId(value: unknown): value is ZCodeAdapterId {
	return value === ZCODE_ADAPTER_ID || value === ZCODE_WRITER_ADAPTER_ID;
}

/** Stable JSON (sorted keys) so the same follow-up request always digests the same. */
export function zcodeFollowUpStableJson(value: unknown): string {
	return followUpRequestStableJson(value);
}

/** Digest of one ZCode follow-up request: the source run + step, the recorded session, and the follow-up text. */
export function zcodeFollowUpRequestDigest(input: { sourceRunId: string; sourceStepIndex: number; sessionId: string; followUp: string }): string {
	return crypto.createHash("sha256")
		.update(zcodeFollowUpStableJson({ sourceRunId: input.sourceRunId, sourceStepIndex: input.sourceStepIndex, sessionId: input.sessionId, followUp: input.followUp }))
		.digest("hex");
}

/** The follow-up run id derived from the request digest (UUID-shaped, same recipe as external-job follow-ups). */
export function zcodeFollowUpRunId(requestDigest: string): string {
	return followUpRequestRunId(requestDigest);
}

export const ZCODE_REASONING_LEVELS = ["low", "high", "max"] as const;
export type ZCodeReasoningLevel = typeof ZCODE_REASONING_LEVELS[number];

export const ZCODE_DRIVER_BASE_DISALLOW = [
	"AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "Task",
	"CreateWorkflow", "CronCreate", "CronPauseSelf", "OffPeakCreate", "Skill",
] as const;
export const ZCODE_DIRECT_BASE_DISALLOW = [...ZCODE_DRIVER_BASE_DISALLOW, "Agent"] as const;
export const ZCODE_READ_ONLY_EXTRA_DISALLOW = ["Write", "Edit", "Bash"] as const;

/**
 * P1-1: the tools a top-level (direct) ZCode session can carry — the 20 of a
 * GLM-5.3-Flash request captured on 2026-12-14 plus Glob, Grep, and WebSearch,
 * which GLM-5.4 sessions also list; the retired wrapper carried the same
 * `KNOWN_DIRECT_TOOLS` list. Limitation: direct mode narrows by denylist
 * (`--disallowed-tools` has no allowlist form), so only these known names can
 * be denied; a tool ZCode adds later is denied only once it is named here.
 * The driver strategy has no such gap: its worker profile carries the exact
 * whitelist.
 */
export const ZCODE_KNOWN_DIRECT_TOOLS = [
	"Bash", "Edit", "Read", "Write", "Glob", "Grep", "WebSearch", "TodoRead", "TodoWrite", "WebFetch",
	"Skill", "TaskStop", "ListModels", "CreateSession", "ForkSession", "InterruptSession", "ListSessions",
	"ReadSession", "RenameSession", "SendToSession", "SendMessage", "WaitSessions", "mcp__codegraph__codegraph_explore",
] as const;

export const ZCODE_ENV_ALLOWLIST = [
	"PATH", "HOME", "USERPROFILE", "USER", "LOGNAME", "TMPDIR",
	"ZCODE_CLI_BIN", "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE",
	"ZCODE_DATA_BASE_DIR", "ZCODE_STORAGE_DIR", "ZCODE_SESSION_DB_PATH",
	"ZCODE_CREDENTIALS_FILE", "ZCODE_PROVIDER_ID", "ZCODE_MAX_TOOL_CONCURRENCY",
	"ZCODE_ADAPTER_RUNNER",
	"PI_SUBAGENT_CHILD", "PI_SUBAGENT_RUNNER_PID",
	"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
	"http_proxy", "https_proxy", "no_proxy",
	"SSL_CERT_FILE", "SSL_CERT_DIR",
] as const;

/** P1: Pi tool name to ZCode tool name; the retired wrapper's correspondence table. */
const PI_TOOL_TO_ZCODE: Record<string, string> = {
	read: "Read",
	grep: "Grep",
	find: "Glob",
	ls: "Bash",
	bash: "Bash",
	edit: "Edit",
	write: "Write",
	"mcp:codegraph/codegraph_explore": "mcp__codegraph__codegraph_explore",
};

/**
 * Map one Pi `tools` entry to its ZCode tool name. ZCode-style names pass
 * through; names with no ZCode counterpart are dropped, so the mapping can
 * never widen a whitelist.
 */
export function mapPiToolToZCode(toolName: string): string | undefined {
	const key = toolName.trim().toLowerCase();
	if (PI_TOOLS_WITHOUT_ZCODE.has(key)) return undefined;
	// Own properties only: prototype keys like "constructor" would stringify a function into argv.
	const zcodeName = Object.hasOwn(PI_TOOL_TO_ZCODE, key) ? PI_TOOL_TO_ZCODE[key] : undefined;
	if (zcodeName) return zcodeName;
	// No `*`: a wildcarded name is not a tool, and carrying the star would let a
	// whitelist smuggle an unbounded entry past the mapping.
	return /^[A-Za-z0-9_:.-]+$/.test(toolName) && toolName.trim().length > 0 ? toolName.trim() : undefined;
}

/** Pi-side tool names with no ZCode counterpart; the mapping drops them. */
const PI_TOOLS_WITHOUT_ZCODE: ReadonlySet<string> = new Set(["contact_supervisor"]);

/** P1 defaults: the read-only built-in, and the writer built-in adding Bash/Edit/Write. */
const ZCODE_READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "TodoWrite", "TodoRead", "mcp__codegraph__codegraph_explore"] as const;
const ZCODE_WRITER_TOOLS = ["Read", "Bash", "Edit", "Write", "Glob", "Grep", "TodoWrite", "TodoRead", "mcp__codegraph__codegraph_explore"] as const;

/**
 * P2: the exact `<subagent_context_rules>` footer from the retired
 * `zcode-subagent` wrapper, appended after the caller's prompt; the agent
 * prompt itself stays byte-for-byte unchanged.
 */
const CONTEXT_RULES = [
	"<subagent_context_rules>",
	"Every step of this run pays for its whole conversation again, so keep what enters it small.",
	"- Read returns at most about 64 KB (roughly 1,000-1,600 lines) and silently drops the rest. Check the size first (`wc -c`, `wc -l`). Files over 30 KB: locate what you need with `grep -n`, then read only those line ranges (`offset` / `limit`, 400 lines at a time).",
	"- Read each file once and reuse what is already in this conversation; do not read again to confirm.",
	"- Bound command output: `| head -n 80`, `| tail -n 80`, `wc -l`; `git log --oneline -n 20`, `git diff --stat`, `rg -n <pattern> <dir> | head -n 60`. Never `cat` a whole file.",
	"- Search before reading (`rg -n` / `grep -rn` with a directory); in a repo with a `.codegraph/` directory use `codegraph explore \"...\"` first.",
	"- Long reports, logs and generated material go to files on disk; excerpts pasted into the conversation stay under 60 lines.",
	"</subagent_context_rules>",
].join("\n");

/** The --attach helper prompt for oversized prompts (same as the retired wrapper). */
const ATTACH_HELPER_PROMPT = "请完整阅读附件文件中的 <System instructions> 与 <Task>，并严格按要求执行。";

export interface ZCodeModelSelection {
	providerId: string;
	modelId: string;
	/** Omitted when neither the launch nor the agent names a Pi thinking level. */
	reasoningLevel?: ZCodeReasoningLevel;
}

export interface ZCodeOverride {
	selection?: ZCodeModelSelection;
	/** Model identity for modelScope reconciliation (modelId or providerId/modelId). */
	model?: string;
	/** Only ever narrows the worker tool set (D3); `Agent` is rejected upstream. */
	excludeTools?: string[];
}

/** The agent-config fields that can pin a model, structurally typed to avoid importing them. */
export interface ZCodeAgentModel {
	model?: string | false;
	modelSource?: { type?: string; model?: string };
	/** Only-narrowing exclusion list (D3); validated in resolveZCodeOverride. */
	excludeTools?: string[];
}

/** P4: collapse Pi's seven-level vocabulary onto ZCode's three reasoning levels. */
export function mapPiThinkingToZCodeReasoningLevel(level: string): ZCodeReasoningLevel {
	switch (level) {
		case "off":
		case "minimal":
		case "low":
		case "medium":
			return "low";
		case "high":
		case "xhigh":
			return "high";
		case "max":
			return "max";
		default:
			throw new Error(`Invalid ZCode thinking level ${JSON.stringify(level)}; expected one of ${THINKING_LEVELS.join(", ")}.`);
	}
}

function agentPinnedModel(agent: ZCodeAgentModel | undefined): string | undefined {
	const model = typeof agent?.model === "string" ? agent.model : undefined;
	if (!model) return undefined;
	if (agent?.modelSource?.type === "subagents.defaultModel" && agent.modelSource.model === model) return undefined;
	return model;
}

function readDefaultProviderId(configPath: string): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
	} catch {
		return undefined;
	}
	const root = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
	const config = root?.config !== null && typeof root?.config === "object" ? (root.config as Record<string, unknown>) : undefined;
	const selection = (config?.defaultModelSelection ?? root?.defaultModelSelection) as Record<string, unknown> | undefined;
	return typeof selection?.providerId === "string" && selection.providerId ? selection.providerId : undefined;
}

export function validateExcludeTools(excludeTools: readonly string[] | undefined): readonly string[] | undefined {
	if (!excludeTools) return undefined;
	for (const tool of excludeTools) {
		// ZCode-style MCP names contain double underscores; Pi-style ones contain
		// slashes. A wildcard is refused explicitly: exclusions only narrow, and a
		// bare "*" reads as "exclude everything", which the adapter must not mean.
		if (tool === "*" || !/^[A-Za-z0-9_:./\\/-]+$/.test(tool)) throw new Error(`Invalid ZCode excludeTools entry ${JSON.stringify(tool)}; expected ZCode or Pi tool names.`);
		if (tool.toLowerCase() === "agent") throw new Error("ZCode excludeTools cannot remove 'Agent': the driver launcher needs it to start the worker.");
	}
	return excludeTools;
}

/**
 * Resolve an explicit model and thinking level for a code-owned ZCode adapter.
 * Returns undefined when nothing was requested, so the CLI keeps its own
 * configured selection. The level travels as Pi's `:level` suffix; Pi levels
 * collapse onto ZCode's `low/high/max` (P4) and `subagents.maxThinking` is
 * enforced against the requested Pi level before the mapping.
 */
export function resolveZCodeOverride(input: {
	model?: string;
	agent?: ZCodeAgentModel;
	thinking?: string;
	thinkingCeiling?: ThinkingLevel;
	agentName?: string;
	runId?: string;
	/** Test injection replacing ~/.zcode/v2/provider_config.json. */
	defaultProviderConfigPath?: string;
	env?: NodeJS.ProcessEnv;
}): ZCodeOverride | undefined {
	const excludeTools = validateExcludeTools(input.agent?.excludeTools);
	const launchModel = input.model === undefined || input.model.trim().length === 0 ? undefined : input.model.trim();
	const pinnedModel = agentPinnedModel(input.agent);
	let piLevel: string | undefined;
	let baseModel = "";
	if (launchModel !== undefined) {
		const split = splitKnownThinkingSuffix(launchModel);
		if (split.baseModel) {
			// A full launch model with an optional suffix wins outright.
			baseModel = split.baseModel;
			piLevel = suffixLevel(split.thinkingSuffix);
		} else if (split.thinkingSuffix) {
			// A bare level rides on the agent's own model.
			piLevel = split.thinkingSuffix.slice(1);
			baseModel = pinnedModel !== undefined ? splitKnownThinkingSuffix(pinnedModel).baseModel : "";
		} else {
			baseModel = launchModel;
		}
	} else if (pinnedModel !== undefined) {
		const split = splitKnownThinkingSuffix(pinnedModel);
		baseModel = split.baseModel;
		piLevel = suffixLevel(split.thinkingSuffix);
	}
	if (input.thinking !== undefined) {
		const thinking = input.thinking.trim();
		// An explicit request is validated even when the model suffix already
		// carries a level, so `model: x:high` + `thinking: turbo` is an error.
		if (!(THINKING_LEVELS as readonly string[]).includes(thinking)) {
			throw new Error(`Invalid ZCode thinking level ${JSON.stringify(input.thinking)}; expected one of ${THINKING_LEVELS.join(", ")}.`);
		}
		if (!piLevel) piLevel = thinking;
	}
	if (!piLevel && !baseModel) {
		return excludeTools && excludeTools.length > 0 ? { excludeTools: [...excludeTools] } : undefined;
	}
	if (piLevel) {
		// The ceiling compares the requested Pi level (same rule as the Pi-native
		// runner), not the ZCode level it maps to; the mapped level is legal by
		// construction because the mapping's range is exactly the ZCode levels.
		assertThinkingWithinCeiling({ model: `:${piLevel}`, ceiling: input.thinkingCeiling, agent: input.agentName, runId: input.runId });
	}
	if (!baseModel) {
		throw new Error(`A ZCode reasoning level needs a model to pin: no model was named on the launch or the agent, so ${JSON.stringify(`:${piLevel}`)} cannot be applied.`);
	}
	const explicitProvider = baseModel.includes("/") ? baseModel.slice(0, baseModel.indexOf("/")) : undefined;
	const modelId = explicitProvider !== undefined ? baseModel.slice(baseModel.indexOf("/") + 1) : baseModel;
	const providerId = explicitProvider ?? (input.env?.ZCODE_PROVIDER_ID?.trim() || undefined) ?? (input.defaultProviderConfigPath !== undefined
		? readDefaultProviderId(input.defaultProviderConfigPath)
		: readDefaultProviderId(path.join(os.homedir(), ".zcode", "v2", "provider_config.json")));
	if (!providerId) {
		throw new Error(`Cannot resolve a ZCode providerId for model ${JSON.stringify(baseModel)}; name it as '<providerId>/<modelId>', set ZCODE_PROVIDER_ID, or configure defaultModelSelection.providerId in ~/.zcode/v2/provider_config.json.`);
	}
	return {
		selection: { providerId, modelId, ...(piLevel !== undefined ? { reasoningLevel: mapPiThinkingToZCodeReasoningLevel(piLevel) } : {}) },
		model: baseModel,
		...(excludeTools && excludeTools.length > 0 ? { excludeTools: [...excludeTools] } : {}),
	};
}

/**
 * The ZCode modelId an agent's pinned Pi model names (`provider/model[:level]` → `modelId`),
 * or undefined when the agent pins no model. A resumed session keeps the model saved
 * inside it, so a follow-up whose agent now pins a different model cannot carry the
 * agent's context-window overlay onto that session.
 */
export function zcodePinnedModelId(model: string | undefined): string | undefined {
	const pinned = model?.trim();
	if (!pinned) return undefined;
	const base = splitKnownThinkingSuffix(pinned).baseModel || pinned;
	return base.includes("/") ? base.slice(base.indexOf("/") + 1) : base;
}

/**
 * A ZCode launch pins a model the Pi registry does not know, so an enforced
 * model scope can only be honored by checking the id the CLI will actually
 * run. Same contract as the Claude Code adapter: enforced scopes fail closed.
 */
export function assertZCodeModelScope(input: { scopes: readonly ResolvedModelScope[]; model?: string; agent: string; runId?: string }): void {
	const enforced = input.scopes.filter((scope) => scope.enforce === true);
	if (enforced.length === 0) return;
	if (!input.model) {
		const subject = input.runId ? `agent '${input.agent}' run '${input.runId}'` : `agent '${input.agent}'`;
		throw new Error(`${subject} does not name a ZCode model, so it cannot be checked against an enforced subagent model scope (modelScope). Name the model on the launch, or in the agent's frontmatter, or turn enforcement off.`);
	}
	for (const scope of enforced) {
		const violation = checkModelScope(input.model, scope, "explicit");
		if (violation) throw new Error(violation.message);
	}
}

/** The retired wrapper's old desktop install path; launches against it are refused. */
export const ZCODE_DESKTOP_INSTALL_PREFIX = "/opt/ZCode/";

export function looksLikeZCodeDesktopPath(binaryPath: string): boolean {
	return binaryPath === "/opt/ZCode/zcode" || binaryPath.startsWith(ZCODE_DESKTOP_INSTALL_PREFIX);
}

/** Refuse the old desktop binary; its CLI surface predates stream-json launches. */
export function assertNotOldZCodeDesktopBinary(binaryPath: string): void {
	let resolved: string | undefined;
	try {
		resolved = fs.realpathSync(binaryPath);
	} catch (error) {
		if (looksLikeZCodeDesktopPath(binaryPath)) {
			throw new Error(`Refusing to launch the old ZCode desktop binary at ${binaryPath}; install the CLI build (e.g. ~/.local/bin/zcode) instead.`);
		}
		throw error;
	}
	if (looksLikeZCodeDesktopPath(resolved)) {
		throw new Error(`Refusing to launch the old ZCode desktop binary at ${resolved}; install the CLI build (e.g. ~/.local/bin/zcode) instead.`);
	}
}

function findExecutableOnPath(command: string, env: NodeJS.ProcessEnv | undefined): string | undefined {
	for (const directory of (env?.PATH ?? process.env.PATH ?? "").split(path.delimiter)) {
		if (!directory) continue;
		const candidate = path.join(directory, command);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return fs.realpathSync(candidate);
		} catch {}
	}
	return undefined;
}

function resolveWorkerTools(adapter: ZCodeAdapterId, tools: readonly string[] | undefined, excludeTools: readonly string[] | undefined): string[] {
	let list = tools !== undefined && tools.length > 0
		? [...new Set(tools.map(mapPiToolToZCode).filter((tool): tool is string => tool !== undefined))]
		: [...(adapter === ZCODE_ADAPTER_ID ? ZCODE_READ_ONLY_TOOLS : ZCODE_WRITER_TOOLS)];
	// Hard guarantee, both run modes: `--disallowed-tools` only binds the root
	// session's launcher, so in driver mode a whitelist naming a write tool would
	// land verbatim in the read-only worker profile. The read-only adapter
	// therefore sweeps Write/Edit/Bash out of the whitelist itself
	// (case-insensitive like the Agent refusal below); an all-write whitelist
	// then fails the empty check at the bottom.
	if (adapter === ZCODE_ADAPTER_ID) {
		const writeTools = new Set([...ZCODE_READ_ONLY_EXTRA_DISALLOW].map((tool) => tool.toLowerCase()));
		list = list.filter((tool) => !writeTools.has(tool.toLowerCase()));
	}
	// Symmetric with excludeTools: the driver launcher starts the worker through
	// the Agent tool, so the profile must never carry it either. Case-insensitive
	// (P1-3): the mapping preserves the entry's own case, and ZCode-side names
	// are conventionally capitalized but the refusal must not hinge on it.
	if (list.some((tool) => tool.toLowerCase() === "agent")) throw new Error("The ZCode tools whitelist cannot include 'Agent': the driver launcher needs it to start the worker.");
	const excluded = new Set((excludeTools ?? []).map(mapPiToolToZCode).filter((tool): tool is string => tool !== undefined));
	list = list.filter((tool) => !excluded.has(tool));
	// An empty tools list is not a narrowing in ZCode: it can read as "no limit",
	// and a whitelist that maps to nothing is a configuration error, not a
	// license to fall back to the full default set.
	if (list.length === 0) throw new Error("The Pi tools allowlist maps to no ZCode tools; name at least one ZCode tool (e.g. Read, Grep) or clear the whitelist.");
	if (!list.includes("RespondToCoordinator")) list.push("RespondToCoordinator");
	return list;
}

function deriveTaskLabel(prompt: string): string {
	const taskIndex = prompt.indexOf("<Task>");
	const taskPart = taskIndex >= 0 ? prompt.slice(taskIndex + 6) : prompt;
	const line = taskPart.split("\n").map((candidate) => candidate.trim()).find((candidate) => candidate.length > 0 && !/^<[^>]*>$/.test(candidate));
	return (line ?? "pi-subagents task").replace(/^#+\s*/, "").replace(/["\\\n]/g, " ").slice(0, 60).trim() || "pi-subagents task";
}

/** The launcher prompt in driver mode: the root session only starts one Agent call. */
function launcherPrompt(profileName: string, label: string): string {
	return [
		"You are a launcher, not a worker. Start exactly one subagent and acknowledge its result.",
		"",
		"1. Call the Agent tool exactly once with exactly these arguments:",
		`   subagent_type: "${profileName}"`,
		`   description: "${label}"`,
		'   prompt: "Start now: carry out the task described in your agent prompt. Your final assistant message is delivered to the caller as the report."',
		"2. Call no other tool. Do not read files, run commands, or do any part of the task yourself.",
		'3. When the Agent call returns, reply with exactly the single word DONE if its status is "completed"; otherwise reply with the exact error text and nothing else.',
	].join("\n");
}

/**
 * The parser handed to `runExternalCli`. Beyond the shared interface it
 * exposes the hooks the dispatch layer wires up in the next slice: ephemeral
 * delta filtering, raw-log line filtering, oversized-line skipping, the stderr
 * 1308 probe, the immediate-abort terminal, and the usage/session readouts.
 */
export interface ZCodeJsonlParser extends ExternalCliParser {
	isEphemeralDeltaLine?(prefix: string): boolean;
	shouldLogLine?(line: string): boolean;
	parseStderr?(chunk: string): ExternalCliParserProgress | undefined;
	getImmediateAbortTerminal?(): ExternalCliParserTerminal | undefined;
	getUsage(): ZCodeUsageSummary;
	getCompaction(): ZCodeCompactionSummary;
	getExternalSessionId(): string | undefined;
}

/**
 * P1-5 handoff sidecar writer: one JSON line per record, appended with a single
 * `appendFileSync` so a killed process never leaves a torn line. Write failures
 * degrade to one progress notice and never affect the run.
 */
interface ZCodeHandoffWriter {
	append(record: ZCodeHandoffRecord): void;
	tailLines(): string[];
	consumeWriteFailure(): boolean;
}

function createZCodeHandoffWriter(filePath: string): ZCodeHandoffWriter {
	let seq = 0;
	let writeFailed = false;
	const tail: string[] = [];
	return {
		append(record) {
			if (writeFailed) return;
			seq += 1;
			const line = JSON.stringify({ at: new Date().toISOString(), seq, ...record });
			try {
				fs.appendFileSync(filePath, `${line}\n`, { encoding: "utf-8" });
			} catch {
				writeFailed = true;
				return;
			}
			tail.push(line);
			if (tail.length > 3) tail.shift();
		},
		tailLines: () => [...tail],
		consumeWriteFailure: () => {
			const failed = writeFailed;
			writeFailed = false;
			return failed;
		},
	};
}

/**
 * P1-3: a bounded, greppable plain-text failure summary replacing the raw
 * 64 KB stdout tail. Hard cap 20 lines.
 */
function buildZCodeFailureSummary(input: {
	error: string;
	usage: ZCodeUsageSummary;
	compaction: ZCodeCompactionSummary;
	toolCount: number;
	externalSessionId: string | undefined;
	handoffPath?: string;
	handoffTail: string[];
}): string {
	const lines: string[] = [`error: ${input.error.replace(/\s+/g, " ").trim()}`];
	lines.push(`usage: ${input.usage.total.inputTokens} full-prompt tokens across ${input.usage.total.modelRequestCount} model requests`);
	lines.push(`tools: ${input.toolCount} executed`);
	const lastWithTokens = [...input.compaction.compactions].reverse().find((entry) => entry.postCompactTokenCount !== undefined);
	lines.push(`compactions: ${input.compaction.count}${lastWithTokens ? ` (latest ${lastWithTokens.preCompactTokenCount ?? "?"} → ${lastWithTokens.postCompactTokenCount} tokens, ${lastWithTokens.compactReason ?? "unknown reason"})` : ""}`);
	if (input.compaction.stoppedByRapidRefillBreaker) lines.push("hint: a file or tool output may be too large; read it in smaller chunks");
	if (input.externalSessionId !== undefined) lines.push(`session: ${input.externalSessionId}`);
	if (input.handoffPath !== undefined) {
		lines.push(`handoff: ${input.handoffPath}`);
		if (input.handoffTail.length > 0) {
			lines.push("handoff tail:");
			for (const line of input.handoffTail) lines.push(`| ${line}`);
		}
	}
	return lines.slice(0, 20).join("\n");
}

// Real stream lines start {"eventId":"…","payload":{… and only carry "type" at
// the very end, so prefix classification anchors on the leading keys. A
// model.streaming line always carries payload.assistantMessageId; a tool.updated
// line always carries payload.toolCallId.
const STREAMING_LINE_PREFIX = /^\{"eventId":"[^"]+","payload":\{"assistantMessageId":"msg_/;
const TOOL_UPDATED_LINE_PREFIX = /^\{"eventId":"[^"]+","payload":\{"toolCallId":"call_/;
const TOOL_CALL_ID_IN_PREFIX = /"toolCallId":"([^"]+)"/;

export function createZCodeJsonlParser(input?: {
	strategy?: ZCodeExecutionStrategy;
	/** Resumed-run marker passed to the translator: the followed session is the work session (see createZCodeEventTranslator). */
	resumeSessionId?: string;
	callbacks?: ZCodeTranslatorCallbacks;
	usageBudget?: ZCodeUsageBudget;
	/** P1-5: append-only `<asyncDir>/handoff.jsonl` sidecar path; omitted disables the sidecar. */
	handoffPath?: string;
}): ZCodeJsonlParser {
	const handoffWriter = input?.handoffPath !== undefined ? createZCodeHandoffWriter(input.handoffPath) : undefined;
	const translator = createZCodeEventTranslator({
		strategy: input?.strategy ?? "driver",
		...(input?.resumeSessionId !== undefined ? { resumeSessionId: input.resumeSessionId } : {}),
		...(input?.callbacks !== undefined ? { callbacks: input.callbacks } : {}),
		...(input?.usageBudget !== undefined ? { usageBudget: input.usageBudget } : {}),
		...(handoffWriter !== undefined ? { callbacks: { ...input?.callbacks, onHandoffRecord: (record) => handoffWriter.append(record) } } : {}),
	});
	const failureSummary = (error: string): string =>
		buildZCodeFailureSummary({
			error,
			usage: translator.getUsage(),
			compaction: translator.getCompaction(),
			toolCount: translator.getToolCount(),
			externalSessionId: translator.getExternalSessionId(),
			...(input?.handoffPath !== undefined ? { handoffPath: input.handoffPath } : {}),
			handoffTail: handoffWriter?.tailLines() ?? [],
		});
	return {
		parseLine(line) {
			const event = parseExternalCliJsonlEvent(line, "ZCode", MAX_EVENT_TYPE_LENGTH);
			const progress = translator.handleEvent(event);
			if (handoffWriter?.consumeWriteFailure()) {
				return { phase: "thinking", eventCount: 0, message: "writing handoff.jsonl failed; continuing without the handoff log" };
			}
			return progress;
		},
		isEphemeralDeltaLine(prefix) {
			return STREAMING_LINE_PREFIX.test(prefix);
		},
		shouldLogLine(line) {
			return !line.includes('"type":"model.streaming"');
		},
		skipOversizedLine(prefix, byteLength) {
			// A terminal event's line is never skipped: dropping it would discard the
			// answer or mask the failure, so the runner's size error stands. A skipped
			// tool.updated line ends as a placeholder result so no tool stays in flight.
			if (!TOOL_UPDATED_LINE_PREFIX.test(prefix)) return undefined;
			const toolCallId = TOOL_CALL_ID_IN_PREFIX.exec(prefix)?.[1];
			if (toolCallId === undefined) return undefined;
			return translator.endSkippedOversizedTool(toolCallId, byteLength);
		},
		parseStderr(chunk) {
			const progress = translator.handleStderrChunk(chunk);
			if (handoffWriter?.consumeWriteFailure()) {
				return { phase: "thinking", eventCount: 0, message: "writing handoff.jsonl failed; continuing without the handoff log" };
			}
			return progress;
		},
		getImmediateAbortTerminal() {
			return translator.getImmediateAbortTerminal();
		},
		finish() {
			const terminal = translator.finish();
			if (terminal?.state === "failed" && terminal.output === undefined) {
				return { ...terminal, output: failureSummary(terminal.error ?? "ZCode run failed.") };
			}
			return terminal;
		},
		getUsage() {
			return translator.getUsage();
		},
		getCompaction() {
			return translator.getCompaction();
		},
		getExternalSessionId() {
			return translator.getExternalSessionId();
		},
	};
}

function sweepStaleWorkerProfiles(userAgentsDir: string, now: number): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(userAgentsDir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.isFile() || !/^pislim-.*\.md$/.test(entry.name)) continue;
		const candidate = path.join(userAgentsDir, entry.name);
		try {
			if (now - fs.statSync(candidate).mtimeMs > WORKER_PROFILE_MAX_AGE_MS) fs.rmSync(candidate, { force: true });
		} catch {}
	}
}

export function resolveZCodeLaunch(input: {
	adapter: ZCodeAdapterId;
	command: string;
	cwd: string;
	prompt: string;
	asyncDir: string;
	stepIndex: number;
	override?: ZCodeOverride;
	/** D1=B: persisted only as `externalSessionId` today; see the caveats below. */
	resumeSessionId?: string;
	strategy?: ZCodeExecutionStrategy;
	callbacks?: ZCodeTranslatorCallbacks;
	/** P3: `usageBudget.tokens` guards cumulative full-prompt tokens; `toolBudget` is unsupported. */
	usageBudget?: ZCodeUsageBudget;
	/** Present means unsupported: the launch fails instead of silently ignoring it. */
	toolBudget?: unknown;
	/** Pi-level `tools` whitelist from the agent frontmatter, mapped per P1. */
	tools?: readonly string[];
	/**
	 * The agent's resolved `inheritProjectContext`. Driver mode mirrors it into
	 * the worker profile's `injectAgentsMd`, so ZCode itself injects the working
	 * directory's repository instructions. Required and boolean because every
	 * dispatch path resolves it before launch (custom agents normalize to an
	 * explicit boolean at discovery; same contract as child-launch's
	 * `noContextFiles`): a caller that forgets it must fail typecheck instead of
	 * silently handing the worker the repository instructions (slice-7 review
	 * P2-1). Direct mode has no worker profile: ZCode always injects there and
	 * its CLI documents no off switch, so the value is unused in that strategy.
	 */
	inheritProjectContext: boolean;
	/** Optional runner.contextWindow: overrides the selected model's context window so ZCode auto-compacts earlier. */
	contextWindow?: number;
	/** Test override for ~/.zcode/agents. */
	userAgentsDir?: string;
	/** Test-only executable prefix (e.g. a node wrapper). */
	commandPrefixArgs?: readonly string[];
	env?: NodeJS.ProcessEnv;
}): {
	command: string;
	args: string[];
	prompt: string;
	promptFilePath?: string;
	finalOutputPath?: undefined;
	temporaryDirectories: string[];
	/** The scratch directories above are created during resolution, so the runner removes them after the run. */
	temporaryDirectoriesOwned: boolean;
	temporaryFiles: string[];
	environment: { allowlist: readonly string[]; values?: Record<string, string> };
	preflight: ExternalCliPreflightSpec;
	parser: ZCodeJsonlParser;
} {
	if (input.toolBudget !== undefined && input.toolBudget !== null) throw new Error(toolBudgetUnsupportedError(input.toolBudget));

	// Slice 2: `subagent_resume` is wired — the executor resolves the recorded
	// ZCode session of a completed run and passes it here as `resumeSessionId`.
	// A resumed session keeps the model choice saved inside it (no model flag is
	// sent), and direct mode has no temporary driver profile, so the agent's
	// system prompt travels inside the follow-up prompt instead.
	const resumeSessionId = input.resumeSessionId?.trim() || undefined;
	const strategy: ZCodeExecutionStrategy = resumeSessionId !== undefined ? "direct" : input.strategy ?? "driver";
	const prefix = [...(input.commandPrefixArgs ?? [])];
	const promptWithRules = `${input.prompt.trimEnd()}\n\n${CONTEXT_RULES}\n`;

	const tempDirPath = path.join(input.asyncDir, `external-${input.stepIndex}.zcode-tmp`);
	const temporaryDirectories: string[] = [];
	const temporaryFiles: string[] = [];
	const environmentValues: Record<string, string> = {};

	const selection = input.override?.selection;
	// P1-2: the context-window overlay needs the selection's providerId/modelId
	// to ride on. Fail instead of silently dropping it when nothing is pinned.
	if (input.contextWindow !== undefined && selection === undefined) {
		throw new Error("runner.contextWindow needs a pinned ZCode model; name it on the launch or in the agent frontmatter");
	}
	// The same per-run provider config is written for a resumed session: ZCode derives
	// its auto-compaction threshold from the RUNTIME model's properties (the overlay
	// rule applies to any session on that model), not from anything saved in the
	// session. Real log evidence (2026-12-15, resumed worker session + contextWindow
	// 26000): `compact.auto.started {"contextWindow":26000,"effectiveContextWindow":5000,
	// "threshold":0}`. The earlier refusal rested on an untested assumption.
	if (selection) {
		// The provider config mirrors ~/.zcode/profiles/*.json so the CLI cannot
		// tell a per-run pin from an operator profile.
		fs.mkdirSync(tempDirPath, { recursive: true, mode: 0o700 });
		fs.chmodSync(tempDirPath, 0o700);
		// Register before writing: a crash mid-write must still leave the runner a
		// directory it will clean up.
		temporaryDirectories.push(tempDirPath);
		const configPath = path.join(tempDirPath, "provider-config.json");
		// A previous run of the same step may have crashed between create and write.
		fs.rmSync(configPath, { force: true });
		const descriptor = fs.openSync(configPath, "wx", 0o600);
		try {
			fs.writeFileSync(descriptor, JSON.stringify({
				schemaVersion: 1,
				config: {
					providerConfigRules: { providerRules: [] },
					modelConfigRules: {
						// runner.contextWindow: the same per-model overlay the retired
						// wrapper's --context-window wrote into its derived profile; ZCode
						// derives its auto-compaction threshold from it. Real log evidence
						// (GLM-5.3-Flash, ~/.zcode/cli/log/zcode-2026-12-14.jsonl):
						// "contextWindow":120000,"effectiveContextWindow":99000,...,
						// "outputReserveTokens":21000 and "threshold":86000 —
						// threshold = window − 21000 − 13000.
						providerModelRules: input.contextWindow !== undefined
							? [{ providerId: selection.providerId, modelId: selection.modelId, config: { properties: { contextWindow: input.contextWindow } } }]
							: [],
						manualProviderModelRules: [],
					},
					defaultModelSelection: { providerId: selection.providerId, modelId: selection.modelId, ...(selection.reasoningLevel !== undefined ? { options: { reasoningLevel: selection.reasoningLevel } } : {}) },
				},
			}, null, "\t"), { encoding: "utf-8", flag: "wx" });
		} finally {
			fs.closeSync(descriptor);
		}
		environmentValues.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = configPath;
	}

	let command = input.command;
	if (command === "zcode") {
		const cliBin = input.env?.ZCODE_CLI_BIN?.trim();
		if (cliBin) {
			command = cliBin;
		} else {
			const onPath = findExecutableOnPath("zcode", input.env);
			// The desktop build shadows the CLI build on some PATHs; prefer the CLI.
			if (onPath && looksLikeZCodeDesktopPath(onPath)) {
				const localCli = path.join(os.homedir(), ".local", "bin", "zcode");
				try {
					fs.accessSync(localCli, fs.constants.X_OK);
					command = localCli;
				} catch {}
			}
		}
	}

	const baseDisallow = strategy === "driver" ? ZCODE_DRIVER_BASE_DISALLOW : ZCODE_DIRECT_BASE_DISALLOW;
	// The whitelist mapping (and its fail-closed checks) runs for both strategies
	// (P1-1); driver writes it into the worker profile below. Direct mode has no
	// profile to carry it, so it narrows by denylist instead: deny every known
	// direct tool the whitelist omits — the retired wrapper's rule. The mapping
	// always re-adds RespondToCoordinator, so it is never denied.
	const workerTools = resolveWorkerTools(input.adapter, input.tools, input.override?.excludeTools);
	const directKnownDeny = strategy === "direct" && input.tools !== undefined && input.tools.length > 0
		? ZCODE_KNOWN_DIRECT_TOOLS.filter((tool) => !workerTools.includes(tool))
		: [];
	const disallow = [...new Set([
		...baseDisallow,
		...(input.adapter === ZCODE_ADAPTER_ID ? ZCODE_READ_ONLY_EXTRA_DISALLOW : []),
		...(input.override?.excludeTools ?? []).map(mapPiToolToZCode).filter((tool): tool is string => tool !== undefined),
		...directKnownDeny,
	])];

	let profilePath: string | undefined;
	let runPrompt: string;
	const args = [
		...prefix,
		"--cwd", input.cwd,
		"--mode", "yolo",
		"--no-color",
		"--output-format", "stream-json",
	];
	if (strategy === "driver") {
		const userAgentsDir = input.userAgentsDir ?? path.join(os.homedir(), ".zcode", "agents");
		fs.mkdirSync(userAgentsDir, { recursive: true });
		sweepStaleWorkerProfiles(userAgentsDir, Date.now());
		const profileName = `pislim-${process.pid}-${input.stepIndex}-${crypto.randomBytes(3).toString("hex")}`;
		profilePath = path.join(userAgentsDir, `${profileName}.md`);
		const descriptor = fs.openSync(profilePath, "wx", 0o600);
		try {
			fs.writeFileSync(descriptor, [
				"---",
				`name: ${profileName}`,
				"description: pi-subagents worker; generated per run by pi-subagents and deleted on exit",
				`injectAgentsMd: ${input.inheritProjectContext}`,
				"maxTurns: 100",
				`tools: [${workerTools.map((tool) => `"${tool}"`).join(", ")}]`,
				"---",
				"",
				promptWithRules.trimEnd(),
				"",
			].join("\n"), { encoding: "utf-8", flag: "wx" });
		} finally {
			fs.closeSync(descriptor);
		}
		temporaryFiles.push(profilePath);
		runPrompt = launcherPrompt(profileName, deriveTaskLabel(input.prompt));
		args.push("--agent-always-background", "off");
		args.push("--prompt", runPrompt);
	} else if (resumeSessionId !== undefined) {
		// Resume delivers the prompt inline only (--resume with --attach is unverified,
		// and the design forbids opening an unverified path): an oversized follow-up
		// (task + re-sent system prompt + rules) must fail here, before the CLI starts.
		const promptBytes = Buffer.byteLength(promptWithRules, "utf8");
		if (promptBytes > PROMPT_INLINE_LIMIT_BYTES) {
			throw new Error(`ZCode resume prompt exceeds the ${PROMPT_INLINE_LIMIT_BYTES}-byte inline limit (${promptBytes} bytes); a resumed run cannot carry an --attach file, so the follow-up plus re-sent system prompt must fit inline.`);
		}
		runPrompt = promptWithRules;
		args.push("--resume", resumeSessionId);
		args.push("--prompt", runPrompt);
	} else if (Buffer.byteLength(promptWithRules, "utf8") > PROMPT_INLINE_LIMIT_BYTES) {
		// The runner creates this file itself (0600, wx) from the returned prompt.
		runPrompt = promptWithRules;
		const promptFilePath = path.join(input.asyncDir, `external-${input.stepIndex}.zcode-prompt.md`);
		args.push("--attach", promptFilePath);
		args.push("--prompt", ATTACH_HELPER_PROMPT);
		args.push("--disallowed-tools", disallow.join(" "));
		return finalizeLaunch(input, command, args, runPrompt, promptFilePath, temporaryDirectories, temporaryFiles, environmentValues);
	} else {
		runPrompt = promptWithRules;
		args.push("--prompt", runPrompt);
	}
	args.push("--disallowed-tools", disallow.join(" "));
	return finalizeLaunch(input, command, args, runPrompt, undefined, temporaryDirectories, temporaryFiles, environmentValues);
}

function finalizeLaunch(
	input: Parameters<typeof resolveZCodeLaunch>[0],
	command: string,
	args: string[],
	prompt: string,
	promptFilePath: string | undefined,
	temporaryDirectories: string[],
	temporaryFiles: string[],
	environmentValues: Record<string, string>,
): ReturnType<typeof resolveZCodeLaunch> {
	const prefix = [...(input.commandPrefixArgs ?? [])];
	const values = Object.keys(environmentValues).length > 0 ? environmentValues : undefined;
	const strategy: ZCodeExecutionStrategy = input.resumeSessionId !== undefined ? "direct" : input.strategy ?? "driver";
	const parser = createZCodeJsonlParser({
		strategy,
		...(input.resumeSessionId !== undefined ? { resumeSessionId: input.resumeSessionId } : {}),
		...(input.callbacks !== undefined ? { callbacks: input.callbacks } : {}),
		...(input.usageBudget !== undefined ? { usageBudget: input.usageBudget } : {}),
		handoffPath: path.join(input.asyncDir, "handoff.jsonl"),
	});
	return {
		command,
		args,
		prompt,
		...(promptFilePath !== undefined ? { promptFilePath } : {}),
		temporaryDirectories,
		temporaryDirectoriesOwned: temporaryDirectories.length > 0,
		temporaryFiles,
		environment: { allowlist: ZCODE_ENV_ALLOWLIST, ...(values !== undefined ? { values } : {}) },
		preflight: {
			id: input.adapter,
			versionArgs: [...prefix, "--version"],
			helpArgs: [...prefix, "--help"],
			validate(result) {
				if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(result.version)) throw new Error(`Unsupported ZCode version response: ${JSON.stringify(result.version)}.`);
				// The launch flags ZCode must document for this adapter to work. Never
				// require "--output-format" here: help need not spell its value.
				// P2-1: direct launches never pass --agent-always-background, so it is
				// required for the driver strategy only; both strategies deliver the
				// disallow list and can receive an oversized prompt via --attach.
				const requiredHelp = ["zcode ", "--prompt", "--cwd", "--mode", "--disallowed-tools", "--attach", "--resume", "--no-color", ...(strategy === "driver" ? ["--agent-always-background"] : [])];
				for (const required of requiredHelp) {
					if (!result.help.includes(required)) throw new Error(`ZCode help does not document required option ${JSON.stringify(required)}.`);
				}
				assertNotOldZCodeDesktopBinary(result.binaryPath);
			},
		},
		parser,
	};
}

// Re-exports so dispatch code needs only this module; the budget vocabulary itself lives in the translator.
export { describeZCodeToolInput, toolBudgetUnsupportedError, ZCODE_DEFAULT_USAGE_HARD_TOKENS, ZCODE_DEFAULT_USAGE_SOFT_RATIO } from "./zcode-event-translator.ts";
