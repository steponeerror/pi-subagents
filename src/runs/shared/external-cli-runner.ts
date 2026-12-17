import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { finished } from "node:stream/promises";
import type { ExternalProcessStatus, ProcessTreeTerminal } from "../../shared/types.ts";
import { SUBAGENT_STOPPED_MESSAGE, SUBAGENT_TIMED_OUT_MESSAGE } from "../../shared/utils.ts";
import { createOwnedProcessTreeController, type OwnedProcessTreeController } from "../background/owned-process-tree.ts";
import { omitExtensionBindingsEnv } from "./extension-bindings.ts";
import { omitGitRoutingEnv } from "./git-environment.ts";
import {
	invalidateExternalCliPreflight,
	preflightExternalCli,
	resolveExternalCliSpawn,
	type ExternalCliPreflightResult,
	type ExternalCliPreflightSpec,
	type ExternalCliSpawn,
} from "./external-cli-preflight.ts";

const MAX_OUTPUT_TAIL_BYTES = 64 * 1024;
const MAX_ERROR_TAIL_BYTES = 64 * 1024;
const MAX_RAW_LOG_BYTES = 8 * 1024 * 1024;
const MAX_PARSER_LINE_BYTES = 256 * 1024;
const MAX_PARSER_STREAM_BYTES = 32 * 1024 * 1024;
/** Total stdout budget including lines the parser drops before parsing (ephemeral delta lines). */
const MAX_PARSER_WIRE_BYTES = 256 * 1024 * 1024;
const MAX_PARSER_OUTPUT_BYTES = 1024 * 1024;
const MAX_OVERSIZED_LINE_PREFIX_BYTES = 512;
// A skipped line keeps only its prefix in memory, and the stream limit still bounds the run.
// Claude Code puts a read image's base64 in its tool-result line twice.
const MAX_SKIPPABLE_LINE_BYTES = 8 * 1024 * 1024;
const PARSER_PROGRESS_INTERVAL_MS = 100;

export function buildExternalCliPrompt(systemInstructions: string, task: string): string {
	return `<System instructions>\n${systemInstructions.trim()}\n\n<Task>\n${task}`;
}

export interface ExternalCliParserProgress {
	phase: string;
	eventCount: number;
	message?: string;
}

export interface ExternalCliParserTerminal {
	state: "completed" | "failed";
	output?: string;
	error?: string;
	/** Persisted on ExternalProcessStatus for later manual resume (D1=B). */
	externalSessionId?: string;
	/** A quota-style terminal must not invalidate the cached preflight probe. */
	preservePreflightCache?: boolean;
	/** Provider-side quota reset time, persisted on ExternalProcessStatus. */
	quotaResetAt?: string;
	/** The run completed but blew past the usage hard cap before the final report; recorded for operators. */
	budgetExceeded?: { total: number; hardCap: number };
	/** P1-4: the soft usage cap stopped the run at a safe point; subagent_resume can continue it. */
	softBudget?: boolean;
}

export interface ExternalCliParser {
	parseLine(line: string): ExternalCliParserProgress | undefined;
	/** Inspect only a bounded prefix when a non-terminal event exceeds the normal line cap. */
	skipOversizedLine?(prefix: string, byteLength: number): ExternalCliParserProgress | undefined;
	finish(): ExternalCliParserTerminal | undefined;
	/** True when a line is a streaming delta: dropped before parsing, not logged, and counted against the wire cap only. */
	isEphemeralDeltaLine?(prefix: string): boolean;
	/** When defined, the stdout log keeps only lines this returns true for. */
	shouldLogLine?(line: string): boolean;
	/** Inspect a stderr chunk (the adapter keeps its own rolling tail across chunks). */
	parseStderr?(chunk: string): ExternalCliParserProgress | undefined;
	/** A non-retryable failure observed mid-stream: the runner kills the process tree immediately. */
	getImmediateAbortTerminal?(): ExternalCliParserTerminal | undefined;
}

export function parseExternalCliJsonlEvent(line: string, label: string, maxTypeLength: number): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(line) as unknown;
	} catch (error) {
		throw new Error(`${label} emitted malformed JSONL: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} emitted a JSONL event that is not an object.`);
	const event = value as Record<string, unknown>;
	if (typeof event.type !== "string" || !event.type || event.type.length > maxTypeLength) throw new Error(`${label} emitted a JSONL event with an invalid type.`);
	return event;
}

export interface ExternalCliRunResult {
	output: string;
	exitCode: number | null;
	error?: string;
	timedOut?: boolean;
	stopped?: boolean;
	processSignal?: string | null;
	externalProcess: ExternalProcessStatus;
	parserTerminal?: ExternalCliParserTerminal;
	preflight?: ExternalCliPreflightResult;
}

interface StreamLimits {
	stdoutLogBytes?: number;
	stderrLogBytes?: number;
	parserLineBytes?: number;
	parserStreamBytes?: number;
	parserOutputBytes?: number;
}

function narrowLimit(value: number | undefined, ceiling: number, label: string): number {
	if (value === undefined) return ceiling;
	assert(Number.isInteger(value) && value > 0 && value <= ceiling, `${label} may only narrow the code-owned ${ceiling}-byte limit.`);
	return value;
}

function externalEnvironment(allowlist: readonly string[] | undefined, values: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
	// An adapter allowlist is a deliberate choice, so only the inherited default is filtered.
	if (!allowlist) return omitGitRoutingEnv(omitExtensionBindingsEnv(process.env));
	const allowed = new Set(allowlist);
	const env: NodeJS.ProcessEnv = {};
	for (const key of allowed) {
		if (!key || key.includes("=") || key.includes("\0")) throw new Error(`Invalid external CLI environment key: ${JSON.stringify(key)}.`);
		if (process.env[key] !== undefined) env[key] = process.env[key];
	}
	for (const [key, value] of Object.entries(values ?? {})) {
		if (!allowed.has(key)) throw new Error(`External CLI environment value '${key}' is not in the adapter allowlist.`);
		env[key] = value;
	}
	return omitExtensionBindingsEnv(env);
}

function createByteTail(maxBytes: number): { push(chunk: Buffer): void; text(): string } {
	const chunks: Buffer[] = [];
	let bytes = 0;
	return {
		push(chunk) {
			chunks.push(chunk);
			bytes += chunk.length;
			while (bytes > maxBytes && chunks.length > 0) {
				const first = chunks[0]!;
				const excess = bytes - maxBytes;
				if (first.length <= excess) {
					chunks.shift();
					bytes -= first.length;
				} else {
					chunks[0] = first.subarray(excess);
					bytes -= excess;
				}
			}
		},
		text: () => Buffer.concat(chunks, bytes).toString("utf-8"),
	};
}

function writeBoundedLog(source: NodeJS.ReadableStream, stream: fs.WriteStream, chunk: Buffer, state: { bytes: number; total: number }, limit: number): void {
	state.total += chunk.length;
	const remaining = limit - state.bytes;
	if (remaining <= 0) return;
	const bytes = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
	state.bytes += bytes.length;
	if (!stream.write(bytes)) {
		source.pause();
		stream.once("drain", () => source.resume());
	}
}

function classifyInvalidation(error: string): "auth" | "permission" | "launch" {
	if (/auth|unauthori[sz]ed|credential|login/i.test(error)) return "auth";
	if (/permission|forbidden|denied|read.?only/i.test(error)) return "permission";
	return "launch";
}

function terminateExternalProcessTree(pid: number, controller: OwnedProcessTreeController): Promise<ProcessTreeTerminal> {
	if (process.platform !== "win32") return controller.terminate();
	return new Promise((resolve) => {
		const cleanup = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		cleanup.once("error", () => { void controller.terminate().then(resolve); });
		cleanup.once("close", () => { void controller.terminate().then(resolve); });
	});
}

export function runExternalCli(input: {
	command: string;
	args?: string[];
	cwd: string;
	prompt: string;
	asyncDir: string;
	stepIndex: number;
	environment?: { allowlist: readonly string[]; values?: Readonly<Record<string, string>> };
	preflight?: ExternalCliPreflightSpec;
	parser?: ExternalCliParser;
	finalOutputPath?: string;
	promptFilePath?: string;
	temporaryDirectories?: readonly string[];
	/** Single files (not directories) the adapter created and wants removed when the run settles. */
	temporaryFiles?: readonly string[];
	/** Every temporaryDirectories entry is adapter scratch: remove it after the run even if it pre-existed. */
	temporaryDirectoriesOwned?: boolean;
	limits?: StreamLimits;
	registerTimeout?: (stop: (() => void) | undefined) => void;
	registerStop?: (stop: (() => void) | undefined) => void;
	timeoutMessage?: string;
	stopMessage?: string;
	onProcess?: (process: ExternalProcessStatus) => void;
	onParserProgress?: (progress: ExternalCliParserProgress) => void;
	onStdout?: (chunk: Buffer) => void;
	onStderr?: (chunk: Buffer) => void;
}): Promise<ExternalCliRunResult> {
	const limits = {
		stdoutLogBytes: narrowLimit(input.limits?.stdoutLogBytes, MAX_RAW_LOG_BYTES, "stdoutLogBytes"),
		stderrLogBytes: narrowLimit(input.limits?.stderrLogBytes, MAX_RAW_LOG_BYTES, "stderrLogBytes"),
		parserLineBytes: narrowLimit(input.limits?.parserLineBytes, MAX_PARSER_LINE_BYTES, "parserLineBytes"),
		parserStreamBytes: narrowLimit(input.limits?.parserStreamBytes, MAX_PARSER_STREAM_BYTES, "parserStreamBytes"),
		parserOutputBytes: narrowLimit(input.limits?.parserOutputBytes, MAX_PARSER_OUTPUT_BYTES, "parserOutputBytes"),
	};
	return new Promise((resolve, reject) => {
		const startedAt = Date.now();
		const stdoutPath = path.join(input.asyncDir, `external-${input.stepIndex}.stdout.log`);
		const stderrPath = path.join(input.asyncDir, `external-${input.stepIndex}.stderr.log`);
		fs.mkdirSync(input.asyncDir, { recursive: true });
		const stdoutStream = fs.createWriteStream(stdoutPath, { flags: "w" });
		const stderrStream = fs.createWriteStream(stderrPath, { flags: "w" });
		const streamsFinished = Promise.allSettled([finished(stdoutStream), finished(stderrStream)]);
		const createdDirectories: string[] = [];
		let promptFileCreated = false;
		const cleanupTemporaryPaths = () => {
			// The prompt file is only removed when this runner created it: a refused
			// open (EEXIST on a stale path) must leave the existing content untouched.
			if (input.promptFilePath && promptFileCreated) fs.rmSync(input.promptFilePath, { force: true });
			for (const file of input.temporaryFiles ?? []) {
				if (file === input.promptFilePath) continue;
				fs.rmSync(file, { force: true });
			}
			// Adapter scratch directories (temporaryDirectoriesOwned) are removed
			// outright; otherwise a directory that already existed stays untouched
			// (it may hold an operator's files) and only the ones this runner
			// created are removed.
			for (const directory of input.temporaryDirectories ?? []) {
				if (input.temporaryDirectoriesOwned || createdDirectories.includes(directory)) fs.rmSync(directory, { recursive: true, force: true });
			}
		};
		const env = externalEnvironment(input.environment?.allowlist, input.environment?.values);
		let preflight: ExternalCliPreflightResult | undefined;
		let launch: ExternalCliSpawn;
		try {
			for (const directory of input.temporaryDirectories ?? []) {
				// An adapter may create the directory itself while resolving the launch (the
				// ZCode provider-config file is written before the runner starts).
				const existedBefore = fs.existsSync(directory);
				fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
				if (!existedBefore) createdDirectories.push(directory);
			}
			if (input.promptFilePath) {
				const promptDescriptor = fs.openSync(input.promptFilePath, "wx", 0o600);
				promptFileCreated = true;
				try { fs.writeFileSync(promptDescriptor, input.prompt, { encoding: "utf-8" }); }
				finally { fs.closeSync(promptDescriptor); }
			}
			if (input.preflight) preflight = preflightExternalCli(input.command, input.preflight, env, input.cwd);
			launch = resolveExternalCliSpawn(preflight?.binaryPath ?? input.command, input.args ?? [], env);
		} catch (error) {
			const endedAt = Date.now();
			const externalProcess = { startedAt, endedAt, durationMs: endedAt - startedAt, exitCode: 1, processSignal: null, stdoutPath, stderrPath, ...(input.finalOutputPath ? { finalOutputPath: input.finalOutputPath } : {}) } satisfies ExternalProcessStatus;
			stdoutStream.end();
			stderrStream.end();
			void streamsFinished.then((streamResults) => {
				try { cleanupTemporaryPaths(); }
				catch (cleanupError) { reject(cleanupError); return; }
				const streamFailure = streamResults.find((streamResult) => streamResult.status === "rejected");
				if (streamFailure?.status === "rejected") reject(streamFailure.reason);
				else resolve({ output: "", exitCode: 1, error: error instanceof Error ? error.message : String(error), processSignal: null, externalProcess });
			});
			return;
		}
		const stdoutTail = createByteTail(MAX_OUTPUT_TAIL_BYTES);
		const stderrTail = createByteTail(MAX_ERROR_TAIL_BYTES);
		const stdoutLog = { bytes: 0, total: 0 };
		const stderrLog = { bytes: 0, total: 0 };
		let wireBytes = 0;
		let parserBytes = 0;
		let pendingLine = Buffer.alloc(0);
		let pendingLineBytes = 0;
		let pendingLineOversizedAccepted = false;
		/** The current line is a streaming delta: dropped before parsing and not counted against the structured cap. */
		let pendingLineEphemeral = false;
		let parserError: Error | undefined;
		let parserTerminal: ExternalCliParserTerminal | undefined;
		/** True when parserTerminal came from a mid-stream immediate abort (P1-2: close re-queries finish()). */
		let parserTerminalFromAbort = false;
		let latestProgress: ExternalCliParserProgress | undefined;
		let progressTimer: NodeJS.Timeout | undefined;
		let timedOut = false;
		let stopped = false;
		let settled = false;
		let processTree: OwnedProcessTreeController | undefined;
		let processPid: number | undefined;
		let termination: Promise<ProcessTreeTerminal> | undefined;
		// A throwing onProcess fails the run only after the process is stopped and temp paths are removed.
		let callbackFailed = false;
		let callbackError: unknown;
		const notifyProcess = (status: ExternalProcessStatus) => {
			try { input.onProcess?.(status); }
			catch (error) {
				if (callbackFailed) return;
				callbackFailed = true;
				callbackError = error;
				if (!settled && processTree && processPid !== undefined) termination ??= terminateExternalProcessTree(processPid, processTree);
			}
		};
		const flushProgress = () => {
			if (!latestProgress) return;
			input.onParserProgress?.(latestProgress);
			latestProgress = undefined;
		};
		const reportProgress = (progress: ExternalCliParserProgress) => {
			if (!progress.phase || progress.phase.length > 64 || !Number.isSafeInteger(progress.eventCount) || progress.eventCount < 0) {
				failParser(new Error("External CLI parser returned invalid progress metadata."));
				return;
			}
			latestProgress = { ...progress, ...(progress.message ? { message: progress.message.slice(0, 512) } : {}) };
			if (progressTimer) return;
			progressTimer = setTimeout(() => {
				progressTimer = undefined;
				flushProgress();
			}, PARSER_PROGRESS_INTERVAL_MS);
			progressTimer.unref?.();
		};
		const terminate = (reason: "timeout" | "stop") => {
			if (settled || timedOut || stopped || parserError || callbackFailed) return;
			timedOut = reason === "timeout";
			stopped = reason === "stop";
			if (processTree && processPid !== undefined) termination = terminateExternalProcessTree(processPid, processTree);
		};
		const failParser = (error: unknown) => {
			if (parserError) return;
			parserError = error instanceof Error ? error : new Error(String(error));
			if (input.preflight) invalidateExternalCliPreflight(input.command, input.preflight, "parser");
			if (processTree && processPid !== undefined) termination = terminateExternalProcessTree(processPid, processTree);
		};
		/** A non-retryable terminal observed mid-stream kills the process tree right away. */
		const abortFromParser = () => {
			if (parserTerminal || parserError || !input.parser) return;
			const terminal = input.parser.getImmediateAbortTerminal?.();
			if (!terminal) return;
			parserTerminal = terminal;
			parserTerminalFromAbort = true;
			if (processTree && processPid !== undefined && !settled) termination = terminateExternalProcessTree(processPid, processTree);
		};
		const parseLine = (line: Buffer, byteLength = line.length): boolean => {
			if (!input.parser || parserError) return false;
			if (byteLength > limits.parserLineBytes) {
				const progress = input.limits?.parserLineBytes === undefined
					? input.parser.skipOversizedLine?.(line.subarray(0, MAX_OVERSIZED_LINE_PREFIX_BYTES).toString("utf-8"), byteLength)
					: undefined;
				if (progress) { reportProgress(progress); return true; }
				failParser(new Error("External CLI parser line exceeded its byte limit."));
				return false;
			}
			try {
				const progress = input.parser.parseLine(line.toString("utf-8"));
				if (progress) reportProgress(progress);
				abortFromParser();
			} catch (error) { failParser(error); }
			return false;
		};
		const appendPendingLine = (chunk: Buffer) => {
			if (pendingLineEphemeral) return;
			const firstPiece = pendingLineBytes === 0;
			pendingLineBytes += chunk.length;
			if (firstPiece && input.parser?.isEphemeralDeltaLine
				&& input.parser.isEphemeralDeltaLine(chunk.subarray(0, Math.min(MAX_OVERSIZED_LINE_PREFIX_BYTES, chunk.length)).toString("utf-8"))) {
				// Counted against the wire cap only: never parsed, never logged, never
				// charged to the structured 32 MiB stream budget.
				pendingLineEphemeral = true;
				return;
			}
			// Counted right after the ephemeral verdict, so every structured byte —
			// including a skipped oversized line's continuation — charges the same
			// 32 MiB budget the pre-hook adapters always paid.
			parserBytes += chunk.length;
			if (parserBytes > limits.parserStreamBytes) {
				failParser(new Error("External CLI parser stream exceeded its byte limit."));
				return;
			}
			if (pendingLineOversizedAccepted) {
				if (pendingLineBytes > MAX_SKIPPABLE_LINE_BYTES) failParser(new Error("External CLI parser line exceeded its byte limit."));
				return;
			}
			if (pendingLineBytes <= limits.parserLineBytes) {
				pendingLine = Buffer.concat([pendingLine, chunk]);
				return;
			}
			if (pendingLineBytes > MAX_SKIPPABLE_LINE_BYTES) {
				failParser(new Error("External CLI parser line exceeded its byte limit."));
				return;
			}
			if (pendingLine.length > MAX_OVERSIZED_LINE_PREFIX_BYTES) pendingLine = pendingLine.subarray(0, MAX_OVERSIZED_LINE_PREFIX_BYTES);
			const remainingPrefixBytes = MAX_OVERSIZED_LINE_PREFIX_BYTES - pendingLine.length;
			if (remainingPrefixBytes > 0) pendingLine = Buffer.concat([pendingLine, chunk.subarray(0, remainingPrefixBytes)]);
			pendingLineOversizedAccepted = parseLine(pendingLine, pendingLineBytes);
		};
		const finishPendingLine = () => {
			// An ephemeral delta line was never accumulated, so it must not be parsed either.
			const skipParse = pendingLineEphemeral;
			pendingLineEphemeral = false;
			if (!skipParse && !pendingLineOversizedAccepted) parseLine(pendingLine, pendingLineBytes);
			pendingLine = Buffer.alloc(0);
			pendingLineBytes = 0;
			pendingLineOversizedAccepted = false;
		};
		const parseChunk = (chunk: Buffer) => {
			if (!input.parser || parserError) return;
			let start = 0;
			for (let index = 0; index < chunk.length; index++) {
				if (chunk[index] !== 0x0a) continue;
				appendPendingLine(chunk.subarray(start, index));
				finishPendingLine();
				start = index + 1;
			}
			appendPendingLine(chunk.subarray(start));
		};
		const child = spawn(launch.command, launch.args, {
			cwd: input.cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			windowsHide: true,
			detached: process.platform !== "win32",
		}) as ChildProcessWithoutNullStreams;
		if (typeof child.pid === "number") {
			processPid = child.pid;
			processTree = createOwnedProcessTreeController(child.pid, { termGraceMs: 2_000 });
		}
		const initialProcess: ExternalProcessStatus = {
			...(typeof child.pid === "number" ? { pid: child.pid } : {}),
			startedAt,
			stdoutPath,
			stderrPath,
			...(input.finalOutputPath ? { finalOutputPath: input.finalOutputPath } : {}),
		};
		notifyProcess(initialProcess);
		child.stdout.on("data", (chunk: Buffer) => {
			wireBytes += chunk.length;
			if (wireBytes > MAX_PARSER_WIRE_BYTES) {
				failParser(new Error("External CLI parser stream exceeded its byte limit."));
				return;
			}
			parseChunk(chunk);
			if (input.parser?.shouldLogLine) appendLoggedChunk(chunk);
			else writeBoundedLog(child.stdout, stdoutStream, chunk, stdoutLog, limits.stdoutLogBytes);
			input.onStdout?.(chunk);
			stdoutTail.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			writeBoundedLog(child.stderr, stderrStream, chunk, stderrLog, limits.stderrLogBytes);
			input.onStderr?.(chunk);
			stderrTail.push(chunk);
			if (!input.parser?.parseStderr || parserError) return;
			try {
				const progress = input.parser.parseStderr(chunk.toString("utf-8"));
				if (progress) reportProgress(progress);
				abortFromParser();
			} catch (error) { failParser(error); }
		});
		input.registerTimeout?.(() => terminate("timeout"));
		input.registerStop?.(() => terminate("stop"));
		child.stdin.on("error", () => {});
		child.stdin.end(input.promptFilePath ? undefined : input.prompt);
		let spawnError: Error | undefined;
		child.once("error", (error) => { spawnError = error; });
		// When the adapter filters the stdout log, lines are written only once a full
		// line has been seen; the partial tail is flushed when the stream ends.
		let logPendingLine = Buffer.alloc(0);
		const writeLoggedLine = (line: Buffer) => {
			if (input.parser?.shouldLogLine && !input.parser.shouldLogLine(line.toString("utf-8"))) return;
			writeBoundedLog(child.stdout, stdoutStream, line, stdoutLog, limits.stdoutLogBytes);
		};
		const appendLoggedChunk = (chunk: Buffer) => {
			let start = 0;
			for (let index = 0; index < chunk.length; index++) {
				if (chunk[index] !== 0x0a) continue;
				writeLoggedLine(Buffer.concat([logPendingLine, chunk.subarray(start, index + 1)]));
				logPendingLine = Buffer.alloc(0);
				start = index + 1;
			}
			if (start < chunk.length) logPendingLine = Buffer.concat([logPendingLine, chunk.subarray(start)]);
		};
		child.stdout.once("end", () => {
			if (logPendingLine.length > 0) {
				writeLoggedLine(logPendingLine);
				logPendingLine = Buffer.alloc(0);
			}
		});
		child.stdout.once("end", () => {
			if (!input.parser || parserError) return;
			if (pendingLineBytes > 0) finishPendingLine();
			try {
				parserTerminal = input.parser.finish();
				if (!parserTerminal) failParser(new Error("External CLI parser did not produce a terminal state."));
				else if (Buffer.byteLength(parserTerminal.output ?? "", "utf-8") > limits.parserOutputBytes) failParser(new Error("External CLI parser terminal output exceeded its byte limit."));
				else if (Buffer.byteLength(parserTerminal.error ?? "", "utf-8") > 4 * 1024) failParser(new Error("External CLI parser terminal error exceeded its byte limit."));
			} catch (error) { failParser(error); }
		});
		child.once("close", (exitCode, signal) => {
			settled = true;
			if (progressTimer) clearTimeout(progressTimer);
			flushProgress();
			input.registerTimeout?.(undefined);
			input.registerStop?.(undefined);
			void (async () => {
				const treeProof = termination ? await termination : processTree ? await processTree.finishAfterWriterClose() : undefined;
				// P1-2: a terminal that came from an immediate abort predates the stream's
				// final events (the killed process's stdout may never reach "end"), so
				// re-query the parser's settled verdict; adopt it when it produced one.
				if (parserTerminalFromAbort && !parserError && input.parser) {
					try {
						const refined = input.parser.finish();
						if (refined) {
							if (Buffer.byteLength(refined.output ?? "", "utf-8") > limits.parserOutputBytes || Buffer.byteLength(refined.error ?? "", "utf-8") > 4 * 1024) {
								failParser(new Error("External CLI parser terminal output exceeded its byte limit."));
							} else {
								parserTerminal = refined;
							}
						}
					} catch (error) { failParser(error); }
				}
				const endedAt = Date.now();
				const externalProcess: ExternalProcessStatus = {
					...initialProcess,
					endedAt,
					durationMs: endedAt - startedAt,
					exitCode,
					processSignal: signal,
					stdoutBytes: stdoutLog.total,
					stderrBytes: stderrLog.total,
					...(stdoutLog.total > stdoutLog.bytes ? { stdoutTruncated: true } : {}),
					...(stderrLog.total > stderrLog.bytes ? { stderrTruncated: true } : {}),
					...(parserTerminal?.externalSessionId ? { externalSessionId: parserTerminal.externalSessionId } : {}),
					...(parserTerminal?.quotaResetAt ? { quotaResetAt: parserTerminal.quotaResetAt } : {}),
					...(parserTerminal?.softBudget === true ? { softBudget: true } : {}),
				};
				notifyProcess(externalProcess);
				const stderr = stderrTail.text().trim();
				const parserFailure = parserError?.message ?? (parserTerminal?.state === "failed" ? parserTerminal.error ?? "External CLI parser reported terminal failure." : undefined);
				const treeFailure = process.platform !== "win32" && treeProof?.state === "unknown"
					? `Process-tree cleanup failed: ${treeProof.reason}.`
					: undefined;
				const error = stopped
					? input.stopMessage ?? SUBAGENT_STOPPED_MESSAGE
					: timedOut
						? input.timeoutMessage ?? SUBAGENT_TIMED_OUT_MESSAGE
						: spawnError?.message ?? parserFailure ?? treeFailure ?? (exitCode === 0 ? undefined : stderr || `External CLI exited with code ${exitCode}.`);
				if (error && input.preflight && !parserError && parserTerminal?.preservePreflightCache !== true) invalidateExternalCliPreflight(input.command, input.preflight, classifyInvalidation(error));
				// P1-3: a structured parser output (failure summaries included) beats the
				// raw 64 KB stdout tail; the full stream still goes to the stdout log.
				const parserOutput = !parserError && parserTerminal?.output !== undefined && parserTerminal.output.length > 0 ? parserTerminal.output : undefined;
				const logPointers = [`stdout log: ${stdoutPath}`];
				// Only point at the stderr log when it holds something: an empty file is noise in a 20-line summary.
				try {
					if (fs.statSync(stderrPath).size > 0) logPointers.push(`stderr log: ${stderrPath}`);
				} catch {
					/* the log never got created; nothing to point at */
				}
				const output = parserOutput !== undefined && parserTerminal?.state === "failed"
					? `${parserOutput.trimEnd()}\n${logPointers.join("\n")}`
					: (parserOutput ?? (!parserError && parserTerminal?.state === "completed" ? parserTerminal.output ?? "" : stdoutTail.text())).trim();
				const result: ExternalCliRunResult = {
					output,
					exitCode: timedOut || stopped || spawnError || parserFailure || treeFailure ? 1 : exitCode,
					...(error ? { error } : {}),
					...(timedOut ? { timedOut: true } : {}),
					...(stopped ? { stopped: true } : {}),
					processSignal: signal,
					externalProcess,
					...(parserTerminal ? { parserTerminal } : {}),
					...(preflight ? { preflight } : {}),
				};
				stdoutStream.end();
				stderrStream.end();
				const streamResults = await streamsFinished;
				const streamFailure = streamResults.find((streamResult) => streamResult.status === "rejected");
				try { cleanupTemporaryPaths(); }
				catch (cleanupError) { reject(cleanupError); return; }
				if (callbackFailed) reject(callbackError);
				else if (streamFailure?.status === "rejected") reject(streamFailure.reason);
				else resolve(result);
			})().catch(reject);
		});
	});
}
