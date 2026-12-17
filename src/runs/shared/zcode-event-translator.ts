/**
 * Transport-free translator for the ZCode CLI `stream-json` event stream.
 *
 * Phase 1 feeds this one JSON object per line from `runExternalCli`; a later
 * phase can feed the same state machine from `app-server` notifications. The
 * translator owns every ZCode-specific rule: root/child session separation,
 * `ChildEvent` emission for the Pi status machine and transcript, usage
 * accounting without double counting, and the provider-code 1308 quota abort.
 */
import type { ChildEvent, ChildMessage } from "../background/run-child-session.ts";
import type { ExternalCliParserProgress, ExternalCliParserTerminal } from "./external-cli-runner.ts";

export type ZCodeExecutionStrategy = "driver" | "direct";

export interface ZCodeUsageBucket {
	modelRequestCount: number;
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
}

export interface ZCodeUsageSummary {
	root: ZCodeUsageBucket;
	child: ZCodeUsageBucket;
	total: ZCodeUsageBucket;
}

export interface ZCodeQuotaExhaustedInfo {
	code: "1308";
	resetAt?: string;
	message: string;
}

export type ZCodeHandoffRecord =
	| { kind: "tool"; tool: string; target: string; status: "started" | "completed" | "failed" }
	| { kind: "compaction"; compactReason?: string; preCompactTokenCount?: number; postCompactTokenCount?: number }
	| { kind: "model_request"; request: number; inputTokens?: number; outputTokens?: number; cumulativeInputTokens: number; finishReason?: string }
	| { kind: "handoff"; text: string };

export interface ZCodeCompactionRecord {
	operationId?: string;
	boundaryId?: string;
	status?: string;
	trigger?: string;
	compactReason?: string;
	attempt?: number;
	preCompactTokenCount?: number;
	postCompactTokenCount?: number;
	truePostCompactTokenCount?: number;
}

export interface ZCodeCompactionSummary {
	/** Compaction operations observed (started, completed, and skipped attempts all count). */
	count: number;
	/** Set when turn.failed carried attribution.reason "compact_rapid_refill_breaker". */
	stoppedByRapidRefillBreaker: boolean;
	compactions: ZCodeCompactionRecord[];
}

export interface ZCodeTranslatorCallbacks {
	onAttemptStart?: (attempt: { model?: string; thinking?: string; contextLimit?: number }) => void;
	onChildEvent?: (event: ChildEvent) => void;
	onHandoffRecord?: (record: ZCodeHandoffRecord) => void;
}

/** ZCode has no tool-budget channel; a writer who sets one gets a launch error, not silence. */
export interface ZCodeUsageBudget {
	tokens?: { soft?: number; hard?: number };
}

/** Default hard ceiling on cumulative full-prompt tokens (equals the retired wrapper's --max-prompt-tokens default). */
export const ZCODE_DEFAULT_USAGE_HARD_TOKENS = 15_000_000;

/** Soft-cap fraction of the hard ceiling when `usageBudget.tokens.soft` is not configured. */
export const ZCODE_DEFAULT_USAGE_SOFT_RATIO = 0.8;

/** The single error message used when a launch carries a toolBudget; keep the word "unsupported" greppable. */
export function toolBudgetUnsupportedError(toolBudget: unknown): string {
	return `ZCode adapter does not support toolBudget (received ${JSON.stringify(toolBudget)}); tool budgets are unsupported for external CLI runners.`;
}

export interface ZCodeEventTranslator {
	/** Handle one parsed ZCode JSON event; returns the latest progress or undefined. */
	handleEvent(event: Record<string, unknown>): ExternalCliParserProgress | undefined;
	/** Inspect a stderr chunk for the ProviderBusinessError: [1308] quota failure. */
	handleStderrChunk(chunk: string): ExternalCliParserProgress | undefined;
	/** Record that an oversized non-terminal line was skipped; returns gentle progress. */
	/** Close a tool whose updated line was skipped for size, with a placeholder result. */
	endSkippedOversizedTool(toolCallId: string, byteLength: number): ExternalCliParserProgress;
	/** When a non-retryable 1308 or a turn.failed hit, return the aborting terminal immediately, otherwise undefined. */
	getImmediateAbortTerminal(): (ExternalCliParserTerminal & { preservePreflightCache?: boolean; quotaResetAt?: string }) | undefined;
	/** EOF settlement: the final report or failure terminal (with externalSessionId and merged usage). */
	finish(): (ExternalCliParserTerminal & {
		externalSessionId?: string;
		rootSessionId?: string;
		usage?: ZCodeUsageSummary;
		quotaResetAt?: string;
	}) | undefined;
	getUsage(): ZCodeUsageSummary;
	/** Tool calls started by the work session so far (P1-3 failure summary). */
	getToolCount(): number;
	getCompaction(): ZCodeCompactionSummary;
	getExternalSessionId(): string | undefined;
}

const CHILD_SESSION_PREFIX = "sess_subagent_agent_";
const TOOL_PROGRESS_THROTTLE_MS = 2_000;
const MAX_TOOL_RESULT_TEXT_CHARS = 32 * 1024;
const MAX_SUMMARY_CHARS = 160;
/** The launcher replies with exactly this token after handing back; never treat it as the report. */
const LAUNCHER_DONE_PATTERN = /^\s*DONE[\s.!]*$/;
const QUOTA_RESET_PATTERN = /将在 ([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}) 重置/;
// Line-start anchored (the brief's `^`): the handler tests complete lines one
// by one after splitting the rolling tail, so the anchor survives chunk splits
// while a mid-line quotation never matches.
const STDERR_QUOTA_PATTERN = /^ProviderBusinessError:\s*\[1308\]/;
const STDERR_TAIL_BYTES = 256;

type ToolInputsEntry = { name: string; input: Record<string, unknown> | undefined; summary: string };
type InFlightEntry = { name: string; summary: string; startedAt: number };

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : ""))
		.join("");
}

function emptyBucket(): ZCodeUsageBucket {
	return { modelRequestCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

function addUsage(target: ZCodeUsageBucket, usage: Record<string, unknown> | undefined): void {
	if (!usage) return;
	target.modelRequestCount += finiteNumber(usage.modelRequestCount) ?? 0;
	target.inputTokens += finiteNumber(usage.inputTokens) ?? 0;
	target.outputTokens += finiteNumber(usage.outputTokens) ?? 0;
	target.totalTokens += finiteNumber(usage.totalTokens) ?? Math.max(0, (finiteNumber(usage.inputTokens) ?? 0) + (finiteNumber(usage.outputTokens) ?? 0));
	target.cacheReadTokens += finiteNumber(usage.cacheReadTokens) ?? 0;
	target.cacheWriteTokens += finiteNumber(usage.cacheWriteTokens) ?? 0;
	target.reasoningTokens += finiteNumber(usage.reasoningTokens) ?? 0;
}

function sumBuckets(root: ZCodeUsageBucket, child: ZCodeUsageBucket): ZCodeUsageBucket {
	return {
		modelRequestCount: root.modelRequestCount + child.modelRequestCount,
		inputTokens: root.inputTokens + child.inputTokens,
		outputTokens: root.outputTokens + child.outputTokens,
		totalTokens: root.totalTokens + child.totalTokens,
		cacheReadTokens: root.cacheReadTokens + child.cacheReadTokens,
		cacheWriteTokens: root.cacheWriteTokens + child.cacheWriteTokens,
		reasoningTokens: root.reasoningTokens + child.reasoningTokens,
	};
}

/**
 * One-line tool argument summary, aligned with the retired zcode-subagent-watch
 * formatting so operators see the same shape they already know.
 */
export function describeZCodeToolInput(toolName: string, input: unknown): string {
	const args = record(input);
	let summary = "";
	if (args) {
		if (toolName === "Bash" && typeof args.command === "string") summary = args.command;
		else if ((toolName === "Read" || toolName === "Edit" || toolName === "Write") && typeof args.file_path === "string") summary = args.file_path;
		else if ((toolName === "Grep" || toolName === "Glob") && typeof args.pattern === "string") summary = typeof args.path === "string" ? `${args.pattern} in ${args.path}` : args.pattern;
		else if (toolName === "mcp__codegraph__codegraph_explore" && typeof args.query === "string") summary = args.query;
		else if (toolName === "RespondToCoordinator" && typeof args.summary === "string") summary = args.summary;
		else {
			for (const key of ["file_path", "path", "query", "command", "url"]) {
				if (typeof args[key] === "string" && (args[key] as string).length > 0) {
					summary = args[key] as string;
					break;
				}
			}
			if (!summary) {
				try {
					summary = JSON.stringify(args) ?? "";
				} catch {
					summary = "";
				}
			}
		}
	}
	summary = summary.replace(/\s+/g, " ").trim();
	if (summary.length > MAX_SUMMARY_CHARS) summary = `${summary.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
	return summary;
}

function truncateToolResultText(text: string): string {
	if (text.length <= MAX_TOOL_RESULT_TEXT_CHARS) return text;
	return `${text.slice(0, MAX_TOOL_RESULT_TEXT_CHARS)}\n… [truncated]`;
}

export function createZCodeEventTranslator(input: {
	strategy: ZCodeExecutionStrategy;
	/** Resumed-run marker: the one session this run follows is the work session even when it carries the child prefix. */
	resumeSessionId?: string;
	callbacks?: ZCodeTranslatorCallbacks;
	now?: () => number;
	usageBudget?: ZCodeUsageBudget;
}): ZCodeEventTranslator {
	const strategy = input.strategy;
	if (input.resumeSessionId !== undefined && input.resumeSessionId.trim() !== "" && strategy === "driver") {
		throw new Error("ZCode resume runs follow one session directly and must use the direct strategy, not the driver launcher.");
	}
	const resumeSessionId = input.resumeSessionId?.trim() || undefined;
	const callbacks = input.callbacks ?? {};
	const now = input.now ?? Date.now;
	const hardUsageTokens = Math.max(0, input.usageBudget?.tokens?.hard ?? ZCODE_DEFAULT_USAGE_HARD_TOKENS);
	// A configured soft cap at or above the hard cap would never fire before the
	// hard abort, so it reads as "no soft cap" instead of a configuration error.
	const configuredSoftUsageTokens = input.usageBudget?.tokens?.soft;
	const softUsageTokens = configuredSoftUsageTokens === undefined
		? hardUsageTokens * ZCODE_DEFAULT_USAGE_SOFT_RATIO
		: configuredSoftUsageTokens >= hardUsageTokens
			? undefined
			: configuredSoftUsageTokens;

	let eventCount = 0;
	let rootSessionId: string | null = null;
	let lastChildSessionId: string | null = null;
	const childSessionIds = new Set<string>();
	let rootAgentToolCallId: string | null = null;
	let rootAgentResult: Record<string, unknown> | undefined;
	const rootOtherTools = new Set<string>();
	let childAgentEndStatus: string | null = null;

	let observedModel: string | undefined;
	let observedThinking: string | undefined;
	let observedContextLimit: number | undefined;

	const toolInputs = new Map<string, ToolInputsEntry>();
	const inFlightTools = new Map<string, InFlightEntry>();
	const lastToolProgressAt = new Map<string, number>();
	let workerToolCount = 0;
	let workRequests = 0;

	let liveWorkerUsage: ZCodeUsageBucket | undefined;
	// True once per-request assistant message_end events went out on the work
	// session since the last turn boundary; suppresses turn.completed's legacy
	// single emission so turns and tokens are not counted twice.
	let emittedPerRequestMessageEnd = false;
	const rootUsage = emptyBucket();
	const childUsage = emptyBucket();
	let rootTurns = 0;
	let childTurns = 0;
	let childResultType: string | null = null;
	let childReport: string | undefined;
	let directReport: string | undefined;
	let finalResult: { response: string; usage: Record<string, unknown> | undefined } | undefined;

	let abortTerminal: (ExternalCliParserTerminal & { preservePreflightCache?: boolean; quotaResetAt?: string }) | undefined;
	let plainFailTerminal: ExternalCliParserTerminal | undefined;
	let quotaInfo: ZCodeQuotaExhaustedInfo | undefined;
	let skippedOversizedLines = 0;
	let softBudgetStop: { total: number; softCap: number } | undefined;
	// True from the moment a model request ends with tool calls until that batch is
	// done (tool.updated "batch") or the next model request starts: the tools are not
	// in flight yet, but cutting here would cancel a tool ZCode is about to run.
	let toolCallsExpected = false;
	let budgetExceeded: { total: number; hardCap: number } | undefined;
	const compactions: ZCodeCompactionRecord[] = [];
	const compactionByOperationId = new Map<string, ZCodeCompactionRecord>();
	const pendingCompactionBoundaries = new Map<string, { preCompactTokenCount?: number; postCompactTokenCount?: number; truePostCompactTokenCount?: number; compactReason?: string }>();
	let stoppedByRapidRefillBreaker = false;
	const emittedHandoffLines = new Set<string>();

	// On a resumed run the single session being followed IS the work session: its
	// child prefix marks the previous run's worker, not a foreign child, so events
	// for it must be translated, not dropped.
	const isChild = (sessionId: string | null): boolean => resumeSessionId === undefined && sessionId !== null && (sessionId.startsWith(CHILD_SESSION_PREFIX) || childSessionIds.has(sessionId));

	const classify = (sessionId: string | null): "child" | "root" | "unknown" => {
		if (sessionId === null) return "unknown";
		if (isChild(sessionId)) return "child";
		if (rootSessionId === null || rootSessionId === sessionId) {
			rootSessionId ??= sessionId;
			return "root";
		}
		return "unknown";
	};

	// Driver translates only the child session; direct treats the root as the work session.
	// On a resumed run that one session is the work session, so it always classifies "root".
	const isWorkSession = (kind: "child" | "root" | "unknown"): boolean => (strategy === "driver" ? kind === "child" : kind === "root");

	const progress = (phase: string, message?: string): ExternalCliParserProgress => ({ phase, eventCount, ...(message !== undefined ? { message } : {}) });

	/**
	 * Cumulative full-prompt tokens across both sessions plus live per-request
	 * updates. ZCode's usageInputTokens already includes cache-hit tokens (the
	 * retired wrapper verified this by wire capture on 2026-12-14), so cache
	 * read/write tokens are never stacked on top.
	 */
	const fullPromptTokens = (): number => {
		let total = rootUsage.inputTokens + childUsage.inputTokens;
		if (liveWorkerUsage) total += liveWorkerUsage.inputTokens;
		return total;
	};

	/** The report the run would finish with if the stream ended right now. */
	const reportInHand = (): string | undefined => {
		if (strategy === "driver") return childReport?.trim() || textOf(rootAgentResult?.content).trim() || undefined;
		return finalResult?.response?.trim() || directReport?.trim() || undefined;
	};

	const currentExternalSessionId = (): string | undefined => (strategy === "driver" ? (lastChildSessionId ?? rootSessionId ?? undefined) : (rootSessionId ?? undefined));

	/** Arms the soft-cap abort once the last in-flight tool returned and no report is in hand; returns the armed terminal. */
	const armSoftBudgetAbort = (): typeof abortTerminal => {
		if (abortTerminal || softBudgetStop === undefined) return undefined;
		if (reportInHand() !== undefined) {
			softBudgetStop = undefined;
			return undefined;
		}
		if (inFlightTools.size > 0 || toolCallsExpected) return undefined;
		const { total, softCap } = softBudgetStop;
		const terminal: ExternalCliParserTerminal & { preservePreflightCache?: boolean } = {
			state: "failed",
			error: `ZCode soft budget reached: ${total} full-prompt tokens > soft cap ${softCap} (hard cap ${hardUsageTokens}). Stopped at a safe point; resume with subagent_resume to continue.`,
			externalSessionId: currentExternalSessionId(),
			softBudget: true,
		};
		abortTerminal = terminal;
		return terminal;
	};

	/** Enforces the caps: soft stops at a safe point, hard aborts immediately. */
	const enforceUsageBudget = (): ExternalCliParserProgress | undefined => {
		const total = fullPromptTokens();
		if (total > hardUsageTokens) {
			if (abortTerminal?.softBudget || budgetExceeded) return undefined;
			// The report already crossed the finish line: aborting the process would only
			// throw it and the session id away, so let the run complete and record the
			// overshoot on the terminal instead.
			if (reportInHand() !== undefined) {
				budgetExceeded = { total, hardCap: hardUsageTokens };
				return progress("thinking", `usage budget exceeded: ${total} full-prompt tokens > hard cap ${hardUsageTokens}, but the final report is already in hand; completing without aborting.`);
			}
			abortTerminal = { state: "failed", error: `ZCode usage budget exceeded: ${total} full-prompt tokens > hard cap ${hardUsageTokens}.`, externalSessionId: currentExternalSessionId() };
			return progress("failed", abortTerminal.error);
		}
		if (softUsageTokens !== undefined && softBudgetStop === undefined && abortTerminal === undefined && total > softUsageTokens) {
			// The report already crossed the finish line: P1-2 lets the run complete.
			if (reportInHand() !== undefined) return undefined;
			softBudgetStop = { total, softCap: softUsageTokens };
			const armed = armSoftBudgetAbort();
			if (armed) return progress("failed", armed.error);
			return progress("thinking", `usage budget soft limit exceeded: ${total} full-prompt tokens > soft cap ${softUsageTokens}; stopping once the running tool returns.`);
		}
		return undefined;
	};

	const childEvent = (event: ChildEvent): void => {
		callbacks.onChildEvent?.(event);
	};

	const extractResetAt = (text: string): string | undefined => QUOTA_RESET_PATTERN.exec(text)?.[1];

	let stderrTail = "";
	const markQuotaExhausted = (messageSource: string): void => {
		if (abortTerminal) return;
		const resetAt = extractResetAt(messageSource);
		const resets = resetAt ? ` Quota resets at ${resetAt}.` : " Quota reset time unknown.";
		quotaInfo = { code: "1308", ...(resetAt !== undefined ? { resetAt } : {}), message: `ZCode 5-hour quota exhausted (provider code 1308; non-retryable).${resets}` };
		abortTerminal = { state: "failed", error: quotaInfo.message, externalSessionId: currentExternalSessionId(), preservePreflightCache: true, ...(resetAt !== undefined ? { quotaResetAt: resetAt } : {}) };
	};

	const formatToolStartMessage = (): string => {
		const entries = [...inFlightTools.values()];
		const latest = entries.at(-1);
		if (!latest) return "";
		const running = `req #${workRequests}, ${workerToolCount} tools`;
		if (entries.length > 1) return `→ ${latest.name}: ${latest.summary} (+${entries.length - 1} running, ${running})`;
		return `→ ${latest.name}: ${latest.summary} (${running})`;
	};

	const switchToRemainingToolMessage = (finished: InFlightEntry, failed: boolean): ExternalCliParserProgress => {
		const remaining = [...inFlightTools.values()];
		if (remaining.length > 0) {
			const latest = remaining.at(-1)!;
			return progress("tool", `→ ${latest.name}: ${latest.summary} (+${remaining.length - 1} running, req #${workRequests}, ${workerToolCount} tools)`);
		}
		return progress("thinking", `← ${finished.name} ${failed ? "FAILED" : "ok"} · thinking (req #${workRequests}, ${workerToolCount} tools)`);
	};

	const handleToolUpdated = (payload: Record<string, unknown>, sessionId: string | null): ExternalCliParserProgress | undefined => {
		const kind = stringValue(payload.kind);
		const toolCallId = stringValue(payload.toolCallId);
		if (kind === "batch") {
			// End of the tool batch the last request asked for: a pending soft-cap stop is now at a safe point.
			toolCallsExpected = false;
			const armed = armSoftBudgetAbort();
			return armed ? progress("failed", armed.error) : undefined;
		}
		if (!kind || !toolCallId) return undefined;
		const sessionKind = classify(sessionId);

		if (kind === "scheduled") {
			const toolName = stringValue(payload.toolName) ?? "unknown";
			const toolInput = record(payload.input);
			toolInputs.set(toolCallId, { name: toolName, input: toolInput, summary: describeZCodeToolInput(toolName, toolInput) });
			if (sessionKind === "root" && toolName === "Agent") rootAgentToolCallId = toolCallId;
			return undefined;
		}

		if (kind === "started") {
			const entry = toolInputs.get(toolCallId);
			const toolName = entry?.name ?? stringValue(payload.toolName) ?? "unknown";
			if (strategy === "driver" && sessionKind === "root" && toolName !== "Agent") {
				// In driver mode the launcher is only supposed to run one Agent call;
				// any other root tool means the driver agent overstepped its single-call
				// contract. In direct mode the root session IS the worker.
				rootOtherTools.add(toolCallId);
				return undefined;
			}
			if (!isWorkSession(sessionKind)) return undefined;
			const toolSummary = entry?.summary ?? describeZCodeToolInput(toolName, undefined);
			inFlightTools.set(toolCallId, { name: toolName, summary: toolSummary, startedAt: now() });
			workerToolCount += 1;
			callbacks.onHandoffRecord?.({ kind: "tool", tool: toolName, target: toolSummary, status: "started" });
			childEvent({ type: "tool_execution_start", toolCallId, toolName, args: entry?.input ?? {} });
			return progress("tool", formatToolStartMessage());
		}

		if (kind === "progress") {
			const entry = inFlightTools.get(toolCallId);
			if (!entry) return undefined;
			const emittedAt = lastToolProgressAt.get(toolCallId);
			const at = now();
			if (emittedAt !== undefined && at - emittedAt < TOOL_PROGRESS_THROTTLE_MS) return undefined;
			lastToolProgressAt.set(toolCallId, at);
			const elapsedSeconds = Math.max(0, Math.round((finiteNumber(payload.elapsedMs) ?? 0) / 1000));
			const outputBytes = finiteNumber(payload.outputBytes) ?? 0;
			const outputLabel = outputBytes >= 1024 ? `${(outputBytes / 1024).toFixed(1)}KB out` : `${outputBytes}B out`;
			return progress("tool", `→ ${entry.name}: ${entry.summary} (${elapsedSeconds}s, ${outputLabel})`);
		}

		if (kind === "result" || kind === "error") {
			// ZCode result/error events carry no toolName; recover it from the earlier scheduled/started records.
			const entry = toolInputs.get(toolCallId) ?? inFlightTools.get(toolCallId);
			const toolName = entry?.name ?? "unknown";
			const failed = kind === "error";
			const errorPart = record(payload.error);
			const resultPart = record(payload.result);
			const resultText = failed
				? stringValue(errorPart?.message) ?? "tool failed"
				: resultPart
					? textOf(resultPart.content)
					: textOf(payload.content);

			// The launcher-only bookkeeping below is for driver mode, where the root session merely
			// hosts the one Agent call. In direct mode the root session IS the worker (same rule
			// as the "started" branch), so its results must fall through to the worker path.
			// Missing this kept every direct-mode tool "open" forever (2026-12-15: one
			// needs_attention / tool_open_threshold notice per tool for zcode-designer).
			if (sessionKind === "root" && !isWorkSession(sessionKind)) {
				if (toolCallId === rootAgentToolCallId) {
					if (resultPart) rootAgentResult = resultPart;
					else rootAgentResult = { success: !failed, content: [{ type: "text", text: resultText }] };
				} else if (rootOtherTools.has(toolCallId) || toolName !== "Agent") {
					rootOtherTools.add(toolCallId);
				}
				toolInputs.delete(toolCallId);
				return undefined;
			}

			if (!isWorkSession(sessionKind)) return undefined;
			const started = inFlightTools.get(toolCallId) ?? { name: toolName, summary: entry?.summary ?? "", startedAt: now() };
			inFlightTools.delete(toolCallId);
			lastToolProgressAt.delete(toolCallId);
			callbacks.onHandoffRecord?.({ kind: "tool", tool: toolName, target: started.summary, status: failed ? "failed" : "completed" });
			childEvent({ type: "tool_execution_end", toolCallId, toolName, isError: failed });
			const message = {
				role: "toolResult",
				toolCallId,
				toolName,
				isError: failed,
				content: [{ type: "text", text: truncateToolResultText(resultText) }],
				timestamp: now(),
			} as ChildMessage;
			childEvent({ type: "message_end", message });
			// P1-4: a pending soft-cap stop fires only at a safe point — the last
			// in-flight tool just returned its result.
			armSoftBudgetAbort();
			if (abortTerminal) return progress("failed", abortTerminal.error);
			return switchToRemainingToolMessage(started, failed);
		}

		return undefined;
	};

	/**
	 * P1-5: `HANDOFF <step> | <done> | <artifact> | <next>` lines the worker prints.
	 * Each completed model request carries that request's text in a stopReason
	 * session.updated; the final report can repeat the same lines (work-session
	 * turn.completed, then the top-level result), so each distinct line is logged once.
	 * The per-request capture is what makes the sidecar useful when the worker is
	 * killed mid-turn and never writes a report (2026-12-17 acceptance foreman).
	 */
	const emitHandoffLines = (text: string): void => {
		for (const line of text.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("HANDOFF ") || emittedHandoffLines.has(trimmed)) continue;
			emittedHandoffLines.add(trimmed);
			callbacks.onHandoffRecord?.({ kind: "handoff", text: trimmed });
		}
	};

	const compactionNumber = (record: ZCodeCompactionRecord): number => compactions.indexOf(record) + 1;

	const compactionDoneProgress = (record: ZCodeCompactionRecord): ExternalCliParserProgress =>
		progress("thinking", `compaction #${compactionNumber(record)} done: ${record.preCompactTokenCount ?? "?"} → ${record.postCompactTokenCount ?? "?"} tokens (true ${record.truePostCompactTokenCount ?? "?"})`);

	/**
	 * P1-8: `session.updated` compaction events are recognized by payload shape —
	 * `operationId` marks the operation lifecycle (skipped/started/completed),
	 * `boundaryId` marks the boundary summary with pre/post token counts. The
	 * boundary usually arrives between the operation's started and completed
	 * events; its tokens merge into the operation's record, and the done progress
	 * is emitted once per merged boundary.
	 */
	const handleCompactionUpdated = (payload: Record<string, unknown>, operationId: string | undefined, boundaryId: string | undefined): ExternalCliParserProgress | undefined => {
		if (operationId === undefined && boundaryId !== undefined) {
			const linked = [...compactionByOperationId.values()].find((candidate) => candidate.boundaryId === boundaryId);
			if (!linked) {
				pendingCompactionBoundaries.set(boundaryId, {
					...(finiteNumber(payload.preCompactTokenCount) !== undefined ? { preCompactTokenCount: finiteNumber(payload.preCompactTokenCount) } : {}),
					...(finiteNumber(payload.postCompactTokenCount) !== undefined ? { postCompactTokenCount: finiteNumber(payload.postCompactTokenCount) } : {}),
					...(finiteNumber(payload.truePostCompactTokenCount) !== undefined ? { truePostCompactTokenCount: finiteNumber(payload.truePostCompactTokenCount) } : {}),
					...(stringValue(payload.compactReason) !== undefined ? { compactReason: stringValue(payload.compactReason) } : {}),
				});
				return undefined;
			}
			const pre = finiteNumber(payload.preCompactTokenCount);
			const post = finiteNumber(payload.postCompactTokenCount);
			const truePost = finiteNumber(payload.truePostCompactTokenCount);
			if (pre !== undefined) linked.preCompactTokenCount = pre;
			if (post !== undefined) linked.postCompactTokenCount = post;
			if (truePost !== undefined) linked.truePostCompactTokenCount = truePost;
			const reason = stringValue(payload.compactReason);
			if (reason !== undefined) linked.compactReason ??= reason;
			callbacks.onHandoffRecord?.({ kind: "compaction", ...(linked.compactReason !== undefined ? { compactReason: linked.compactReason } : {}), ...(linked.preCompactTokenCount !== undefined ? { preCompactTokenCount: linked.preCompactTokenCount } : {}), ...(linked.postCompactTokenCount !== undefined ? { postCompactTokenCount: linked.postCompactTokenCount } : {}) });
			return compactionDoneProgress(linked);
		}

		let record = compactionByOperationId.get(operationId!);
		if (!record) {
			record = { operationId };
			compactions.push(record);
			compactionByOperationId.set(operationId!, record);
		}
		const trigger = stringValue(payload.trigger);
		const reason = stringValue(payload.compactReason);
		const attempt = finiteNumber(payload.attempt);
		const pre = finiteNumber(payload.preCompactTokenCount);
		if (trigger !== undefined) record.trigger ??= trigger;
		if (reason !== undefined) record.compactReason ??= reason;
		if (attempt !== undefined) record.attempt ??= attempt;
		if (pre !== undefined) record.preCompactTokenCount ??= pre;
		if (boundaryId !== undefined) {
			record.boundaryId = boundaryId;
			const pending = pendingCompactionBoundaries.get(boundaryId);
			if (pending) {
				pendingCompactionBoundaries.delete(boundaryId);
				if (pending.preCompactTokenCount !== undefined) record.preCompactTokenCount = pending.preCompactTokenCount;
				if (pending.postCompactTokenCount !== undefined) record.postCompactTokenCount = pending.postCompactTokenCount;
				if (pending.truePostCompactTokenCount !== undefined) record.truePostCompactTokenCount = pending.truePostCompactTokenCount;
				if (pending.compactReason !== undefined) record.compactReason ??= pending.compactReason;
				callbacks.onHandoffRecord?.({ kind: "compaction", ...(record.compactReason !== undefined ? { compactReason: record.compactReason } : {}), ...(record.preCompactTokenCount !== undefined ? { preCompactTokenCount: record.preCompactTokenCount } : {}), ...(record.postCompactTokenCount !== undefined ? { postCompactTokenCount: record.postCompactTokenCount } : {}) });
				return compactionDoneProgress(record);
			}
		}
		const status = stringValue(payload.status);
		if (status !== undefined) record.status = status;
		if (status === "started") return progress("thinking", `compaction #${compactionNumber(record)} started (${record.preCompactTokenCount ?? "?"} tokens, ${record.compactReason ?? "unknown reason"})`);
		if (status === "skipped") return progress("thinking", `compaction #${compactionNumber(record)} skipped (${record.compactReason ?? "unknown reason"})`);
		return undefined;
	};

	const handleSessionUpdated = (payload: Record<string, unknown>, sessionId: string | null): ExternalCliParserProgress | undefined => {
		const childSessionId = stringValue(payload.childSessionId);
		if (childSessionId !== undefined) {
			childSessionIds.add(childSessionId);
			lastChildSessionId = childSessionId;
			const parentToolCallId = stringValue(payload.parentToolCallId);
			if (parentToolCallId !== undefined) rootAgentToolCallId = parentToolCallId;
			const status = stringValue(payload.status);
			if (status === "completed" || status === "failed") childAgentEndStatus = status;
			return undefined;
		}

		const operationId = stringValue(payload.operationId);
		const boundaryId = stringValue(payload.boundaryId);
		if (operationId !== undefined || boundaryId !== undefined) return handleCompactionUpdated(payload, operationId, boundaryId);

		if (payload.type === "model_request_started" && isWorkSession(classify(sessionId))) {
			// The previous request's tool batch is over once the next request starts.
			toolCallsExpected = false;
			const armed = armSoftBudgetAbort();
			if (armed) return progress("failed", armed.error);
		}
		// P1-5: one handoff line per finished model request of the work session, so the
		// timeline shows how the context grew even when the run dies before turn.completed.
		if (payload.type === "model_request_completed" && isWorkSession(classify(sessionId))) {
			handoffModelRequests += 1;
			const usage = record(payload.usage);
			const inputTokens = finiteNumber(usage?.inputTokens);
			const outputTokens = finiteNumber(usage?.outputTokens);
			const finishReason = stringValue(payload.finishReason);
			callbacks.onHandoffRecord?.({
				kind: "model_request",
				request: handoffModelRequests,
				...(inputTokens !== undefined ? { inputTokens } : {}),
				...(outputTokens !== undefined ? { outputTokens } : {}),
				// Usage of this request is folded in later (turn.completed), so add it here for a running total.
				cumulativeInputTokens: fullPromptTokens() + (inputTokens ?? 0),
				...(finishReason !== undefined ? { finishReason } : {}),
			});
			return undefined;
		}

		if (payload.type === "model_request_failed") {
			const message = stringValue(payload.message) ?? stringValue(payload.providerErrorMessage) ?? stringValue(payload.reason) ?? "";
			const errorCode = payload.providerErrorCode === undefined ? undefined : String(payload.providerErrorCode);
			const statusCode = finiteNumber(payload.statusCode);
			const retryable = payload.retryable;
			if (errorCode === "1308" || (statusCode === 429 && retryable === false && /\[1308\]/.test(message))) {
				markQuotaExhausted(message);
				return progress("failed", quotaInfo ? `quota exhausted (1308)${quotaInfo.resetAt ? `, reset at ${quotaInfo.resetAt}` : ""}` : "quota exhausted (1308)");
			}
			return undefined;
		}

		const sessionKind = classify(sessionId);
		let modelSelection = record(payload.modelSelection);
		if (!modelSelection && (stringValue(payload.modelId) !== undefined || stringValue(payload.providerId) !== undefined)) {
			// Direct streams carry the model as flat payload fields, not a selection object.
			modelSelection = {
				...(stringValue(payload.providerId) !== undefined ? { providerId: payload.providerId } : {}),
				...(stringValue(payload.modelId) !== undefined ? { modelId: payload.modelId } : {}),
			};
		}
		if (modelSelection && isWorkSession(sessionKind)) {
			const options = record(modelSelection.options);
			observedModel = stringValue(modelSelection.modelId) ?? observedModel;
			observedThinking = stringValue(payload.effectiveReasoningLevel) ?? stringValue(options?.reasoningLevel) ?? observedThinking;
			observedContextLimit = finiteNumber(payload.contextWindow) ?? observedContextLimit;
			callbacks.onAttemptStart?.({
				model: observedModel,
				thinking: observedThinking,
				contextLimit: observedContextLimit,
			});
		}

		// Per-model-request live usage on the work session: displayed mid-run, folded
		// into the authoritative buckets at turn boundaries to avoid double counting.
		// Each stopReason session.updated is one completed model request, so it also
		// emits one assistant message_end: that is what drives the runner's turn
		// count (ZCode's turn.completed only fires once per user turn).
		const usage = record(payload.usage);
		if (usage && stringValue(payload.stopReason) !== undefined && isWorkSession(sessionKind)) {
			toolCallsExpected = stringValue(payload.stopReason) === "tool-calls";
			liveWorkerUsage ??= emptyBucket();
			addUsage(liveWorkerUsage, usage);
			const content = typeof payload.content === "string" ? payload.content : "";
			emitHandoffLines(content);
			emitAssistantMessageEnd(content, usage, now());
			emittedPerRequestMessageEnd = true;
		}
		return undefined;
	};

	const assistantUsage = (usage: Record<string, unknown> | undefined): ChildMessage["usage"] => {
		if (!usage) return undefined;
		// ZCode's inputTokens is the full prompt and already contains cacheReadTokens
		// (wire capture 2026-12-14). Pi's usage.input is the fresh part only and
		// cacheRead is reported separately, so passing inputTokens through made a
		// ZCode run look ~10x more expensive than a native run on the status line
		// (2026-12-15: a 25-request scout read 877.8K vs 65K fresh). The budget
		// guard below still reads the full-prompt buckets, unchanged.
		const inputTokens = finiteNumber(usage.inputTokens) ?? 0;
		const cacheReadTokens = finiteNumber(usage.cacheReadTokens) ?? 0;
		return {
			input: Math.max(0, inputTokens - cacheReadTokens),
			output: finiteNumber(usage.outputTokens) ?? 0,
			cacheRead: cacheReadTokens,
			cacheWrite: finiteNumber(usage.cacheWriteTokens) ?? 0,
		};
	};

	const emitAssistantMessageEnd = (text: string, usage: Record<string, unknown> | undefined, timestamp: number): void => {
		const message: ChildMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			...(observedModel !== undefined ? { model: observedModel } : {}),
			...(usage !== undefined ? { usage: assistantUsage(usage) } : {}),
			timestamp,
		} as ChildMessage;
		childEvent({ type: "message_end", message });
	};

	const handleTurnCompleted = (payload: Record<string, unknown>, sessionId: string | null): ExternalCliParserProgress | undefined => {
		const sessionKind = classify(sessionId);
		const usage = record(payload.usage);
		const response = typeof payload.response === "string" ? payload.response : "";
		const resultType = stringValue(payload.resultType) ?? null;
		const timestamp = now();

		if (sessionKind === "child") {
			childTurns += 1;
			if (usage) {
				addUsage(childUsage, usage);
				liveWorkerUsage = undefined;
			} else if (liveWorkerUsage) {
				// A completed turn without its own usage block: fold in the live
				// per-request accumulation so cancelled turns still count their tokens.
				childUsage.modelRequestCount += liveWorkerUsage.modelRequestCount;
				childUsage.inputTokens += liveWorkerUsage.inputTokens;
				childUsage.outputTokens += liveWorkerUsage.outputTokens;
				childUsage.totalTokens += liveWorkerUsage.totalTokens;
				childUsage.cacheReadTokens += liveWorkerUsage.cacheReadTokens;
				childUsage.cacheWriteTokens += liveWorkerUsage.cacheWriteTokens;
				childUsage.reasoningTokens += liveWorkerUsage.reasoningTokens;
				liveWorkerUsage = undefined;
			}
			if (resultType !== null) childResultType = resultType;
			if (response.length > 0) {
				childReport = response;
				emitHandoffLines(response);
			}
			// Legacy-stream fallback: only emit when this turn had no per-request
			// message_end events, so turns and tokens are never counted twice.
			if (strategy === "driver" && !emittedPerRequestMessageEnd) emitAssistantMessageEnd(response, usage, timestamp);
			// Only the work session's turn end may re-arm the fallback: in direct mode a
			// child-prefixed session (one ZCode itself spawned) is not the work session,
			// and clearing the flag here would make the root turn end emit a duplicate.
			if (isWorkSession(sessionKind)) emittedPerRequestMessageEnd = false;
			return progress("completing", `[worker] finished (in ${childUsage.inputTokens} / out ${childUsage.outputTokens}) · finalizing…`);
		}

		if (sessionKind === "root") {
			rootTurns += 1;
			addUsage(rootUsage, usage);
			liveWorkerUsage = undefined;
			if (strategy === "direct") {
				if (response.length > 0) {
					directReport = response;
					emitHandoffLines(response);
				}				// Same legacy-stream fallback as the driver branch above.
				if (!emittedPerRequestMessageEnd) emitAssistantMessageEnd(response, usage, timestamp);
				emittedPerRequestMessageEnd = false;
			}
			return progress("completing", strategy === "direct" ? "[worker] turn finished · finalizing…" : "[launcher] turn finished · finalizing…");
		}

		return undefined;
	};

	let handoffModelRequests = 0;

	const handleTurnStarted = (payload: Record<string, unknown>, sessionId: string | null): ExternalCliParserProgress | undefined => {
		const sessionKind = classify(sessionId);
		if (!isWorkSession(sessionKind)) return undefined;
		// Direct streams announce the launch model on turn.started.intent.modelSelection;
		// seed the observation so assistant messages and the first attempt carry it.
		const intent = record(payload.intent);
		const intentSelection = record(intent?.modelSelection);
		if (intentSelection) {
			observedModel = stringValue(intentSelection.modelId) ?? observedModel;
			observedThinking = stringValue(intentSelection.options && record(intentSelection.options)?.reasoningLevel) ?? observedThinking;
		}
		workRequests += 1;
		if (inFlightTools.size === 0) {
			const label = strategy === "driver" ? "[worker] " : "";
			return progress("thinking", `${label}thinking (req #${workRequests})`);
		}
		return undefined;
	};

	const handleModelStreaming = (payload: Record<string, unknown>, sessionId: string | null): ExternalCliParserProgress | undefined => {
		const kind = stringValue(payload.kind);
		if (kind !== "start") return undefined;
		const sessionKind = classify(sessionId);
		if (!isWorkSession(sessionKind)) return undefined;
		workRequests += 1;
		if (inFlightTools.size === 0) {
			const label = strategy === "driver" ? "[worker] " : "";
			return progress("thinking", `${label}thinking (req #${workRequests})`);
		}
		return undefined;
	};

	const handleTopLevelResult = (event: Record<string, unknown>): ExternalCliParserProgress | undefined => {
		const response = typeof event.response === "string" ? event.response : "";
		const usage = record(event.usage);
		finalResult = { response, usage };
		emitHandoffLines(response);
		// `result.usage` mirrors the root session's own turn.completed usage; only
		// fold it in when no root turn.completed was ever seen, so the same tokens
		// are never counted twice.
		if (rootTurns === 0) addUsage(rootUsage, usage);
		return progress("completing", strategy === "driver" ? "[launcher] handing back · finalizing…" : "finalizing…");
	};

	const handleTurnFailed = (payload: Record<string, unknown>): ExternalCliParserProgress | undefined => {
		const error = record(payload.error);
		const errorCode = error?.code === undefined ? undefined : String(error.code);
		const attribution = record(error?.attribution);
		const providerErrorCode = attribution?.providerErrorCode === undefined ? undefined : String(attribution.providerErrorCode);
		const message = stringValue(error?.message) ?? "ZCode turn failed.";
		if (errorCode === "1308" || providerErrorCode === "1308") {
			markQuotaExhausted(`${message}`);
			return progress("failed", `quota exhausted (1308)${quotaInfo?.resetAt ? `, reset at ${quotaInfo.resetAt}` : ""}`);
		}
		if (attribution?.reason === "compact_rapid_refill_breaker") stoppedByRapidRefillBreaker = true;
		plainFailTerminal = { state: "failed", error: message, externalSessionId: currentExternalSessionId() };
		return progress("failed", message);
	};

	return {
		handleEvent(event) {
			const type = stringValue(event.type);
			const payload = record(event.payload);
			const sessionId = stringValue(event.sessionId) ?? null;
			if (type === undefined) return undefined;
			eventCount += 1;

			// Mirror copies of child-session events on the root stream: register the
			// child id and drop the copy so tools and usage are never counted twice.
			if (payload?.source === "subagent") {
				const mirroredChild = stringValue(payload.childSessionId);
				if (mirroredChild !== undefined) {
					childSessionIds.add(mirroredChild);
					lastChildSessionId = mirroredChild;
				}
				return undefined;
			}

			switch (type) {
				case "session.updated":
					return handleSessionUpdated(payload ?? {}, sessionId) ?? enforceUsageBudget();
				case "tool.updated":
					return (payload ? handleToolUpdated(payload, sessionId) : undefined) ?? enforceUsageBudget();
				case "turn.started":
					return handleTurnStarted(payload ?? {}, sessionId) ?? enforceUsageBudget();
				case "model.streaming":
					return (payload ? handleModelStreaming(payload, sessionId) : undefined) ?? enforceUsageBudget();
				case "turn.completed":
					return handleTurnCompleted(payload ?? {}, sessionId) ?? enforceUsageBudget();
				case "turn.failed":
					return handleTurnFailed(payload ?? {}) ?? enforceUsageBudget();
				case "result":
					return handleTopLevelResult(event) ?? enforceUsageBudget();
				default:
					return enforceUsageBudget();
			}
		},

		handleStderrChunk(chunk) {
			// Reassemble with the previous tail: "ProviderBusinessError:" and "[1308]"
			// can land in different chunks. Only a line that STARTS with the marker
			// counts (the brief's `^` anchor): a worker log quoting the marker mid-line
			// must not kill the run. The tail keeps complete lines plus the final
			// partial one, so a marker straddling two chunks on one line still matches.
			const combined = stderrTail + chunk;
			const lines = combined.split("\n");
			stderrTail = lines.slice(-1).join("").slice(-STDERR_TAIL_BYTES);
			const matchedLine = lines.find((line) => STDERR_QUOTA_PATTERN.test(line));
			if (!matchedLine) return undefined;
			markQuotaExhausted(matchedLine);
			return progress("failed", `quota exhausted (1308)${quotaInfo?.resetAt ? `, reset at ${quotaInfo.resetAt}` : ""}`);
		},

		endSkippedOversizedTool(toolCallId, byteLength) {
			skippedOversizedLines += 1;
			const entry = toolInputs.get(toolCallId) ?? inFlightTools.get(toolCallId);
			const toolName = entry?.name ?? "unknown";
			inFlightTools.delete(toolCallId);
			lastToolProgressAt.delete(toolCallId);
			callbacks.onHandoffRecord?.({ kind: "tool", tool: toolName, target: entry?.summary ?? "", status: "failed" });
			childEvent({ type: "tool_execution_end", toolCallId, toolName, isError: true });
			const message = {
				role: "toolResult",
				toolCallId,
				toolName,
				isError: true,
				content: [{ type: "text", text: `oversized line skipped (${byteLength} bytes)` }],
				timestamp: now(),
			} as ChildMessage;
			childEvent({ type: "message_end", message });
			armSoftBudgetAbort();
			return progress("tool", `← ${toolName}: oversized line skipped (${byteLength} bytes, ${skippedOversizedLines} skipped)`);
		},

		getImmediateAbortTerminal() {
			return abortTerminal;
		},

		finish() {
			// P1-2: a budget overshoot with the report already produced completes the
			// run and records the overshoot instead of discarding the report as a
			// session-less failure.
			const budgetOvershot = budgetExceeded !== undefined || abortTerminal?.error?.includes("usage budget") === true;
			const budgetReport = budgetOvershot ? reportInHand() : undefined;
			if (budgetReport && !LAUNCHER_DONE_PATTERN.test(budgetReport)) {
				return {
					state: "completed",
					output: budgetReport,
					externalSessionId: currentExternalSessionId(),
					rootSessionId: rootSessionId ?? undefined,
					usage: this.getUsage(),
					...(budgetExceeded !== undefined ? { budgetExceeded } : {}),
				};
			}
			if (abortTerminal) {
				return { ...abortTerminal, externalSessionId: strategy === "driver" ? (lastChildSessionId ?? rootSessionId ?? undefined) : (rootSessionId ?? undefined), rootSessionId: rootSessionId ?? undefined, usage: this.getUsage(), ...(quotaInfo?.resetAt !== undefined ? { quotaResetAt: quotaInfo.resetAt } : {}) };
			}
			if (plainFailTerminal) {
				return { ...plainFailTerminal, externalSessionId: strategy === "driver" ? (lastChildSessionId ?? rootSessionId ?? undefined) : (rootSessionId ?? undefined), rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };
			}

			const externalSessionId = strategy === "driver" ? (lastChildSessionId ?? rootSessionId ?? undefined) : (rootSessionId ?? undefined);

			if (strategy === "driver") {
				if (childResultType !== null && childResultType !== "success") {
					const detail = childReport?.trim() ? childReport.trim() : `child turn ended with resultType ${childResultType}`;
					return { state: "failed", error: `ZCode child worker failed: ${detail}`, externalSessionId, rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };
				}
				if (childAgentEndStatus === "failed") {
					return { state: "failed", error: "ZCode child worker reported failure.", externalSessionId, rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };
				}
				if (rootAgentResult && rootAgentResult.success === false) {
					const detail = textOf(rootAgentResult.content).trim();
					return { state: "failed", error: `ZCode launcher Agent call failed${detail ? `: ${detail}` : "."}`, externalSessionId, rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };
				}

				const fromChild = childReport?.trim();
				if (fromChild) return { state: "completed", output: fromChild, externalSessionId, rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };

				const fromRootAgent = textOf(rootAgentResult?.content).trim();
				if (fromRootAgent) return { state: "completed", output: fromRootAgent, externalSessionId, rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };

				const fromFinal = finalResult?.response?.trim();
				if (fromFinal && !LAUNCHER_DONE_PATTERN.test(fromFinal)) return { state: "completed", output: fromFinal, externalSessionId, rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };

				return { state: "failed", error: "ZCode launcher completed without a child report.", externalSessionId, rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };
			}

			// direct mode: fail closed when neither channel produced a report.
			const report = finalResult?.response?.trim() || directReport?.trim() || "";
			if (!report || LAUNCHER_DONE_PATTERN.test(report)) return undefined;
			return { state: "completed", output: report, externalSessionId, rootSessionId: rootSessionId ?? undefined, usage: this.getUsage() };
		},

		getUsage() {
			const root = { ...rootUsage };
			const child = { ...childUsage };
			if (liveWorkerUsage) {
				child.modelRequestCount += liveWorkerUsage.modelRequestCount;
				child.inputTokens += liveWorkerUsage.inputTokens;
				child.outputTokens += liveWorkerUsage.outputTokens;
				child.totalTokens += liveWorkerUsage.totalTokens;
				child.cacheReadTokens += liveWorkerUsage.cacheReadTokens;
				child.cacheWriteTokens += liveWorkerUsage.cacheWriteTokens;
				child.reasoningTokens += liveWorkerUsage.reasoningTokens;
			}
			return { root, child, total: sumBuckets(root, child) };
		},

		getCompaction() {
			return { count: compactions.length, stoppedByRapidRefillBreaker, compactions: compactions.map((entry) => ({ ...entry })) };
		},

		getToolCount() {
			return workerToolCount;
		},

		getExternalSessionId() {
			return strategy === "driver" ? (lastChildSessionId ?? rootSessionId ?? undefined) : (rootSessionId ?? undefined);
		},
	};
}
