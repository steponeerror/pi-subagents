import fs from "node:fs";
import path from "node:path";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import { toolCall } from "../../shared/tool-call.ts";
import { DIRS } from "../../shared/types.ts";
import { resultFilePath } from "./result-files.ts";
import { RESUMABLE_RETENTION_DAYS } from "./async-retention.ts";
import { checkRecordedPidLiveness, isRecordedPid, type RecordedPid } from "./stale-run-reconciler.ts";

export interface UndeliveredCompletion {
	runId: string;
	agent: string;
	sessionId: string;
	status: string;
	endedAt: number;
	/** First line of the run's error, head-truncated to 500 bytes by the producer. */
	error?: string;
	resultPath?: string;
	statusPath?: string;
	recordedAt: number;
	/** Session ids whose chain was already shown the session-start notice for this entry. */
	notifiedSessionIds?: string[];
	/** Set on entries found by scanning the results dir; they are dropped again once the result file is gone. */
	discovered?: boolean;
}

const RESULT_INDEX_RUNS_DIR = path.join("result-index", "runs");
const UNDISPATCHED_ERROR_SUMMARY_MAX_BYTES = 500;

/** First non-empty line of an error text, cut to a byte budget without splitting a character. */
function errorHeadLine(text: string): string {
	const line = text.split("\n").find((candidate) => candidate.trim())?.trim() ?? "";
	if (Buffer.byteLength(line, "utf8") <= UNDISPATCHED_ERROR_SUMMARY_MAX_BYTES) return line;
	let cut = line;
	while (cut.length > 0 && Buffer.byteLength(cut, "utf8") > UNDISPATCHED_ERROR_SUMMARY_MAX_BYTES) cut = cut.slice(0, -1);
	return cut;
}
const UNDISPATCHED_STATES = new Set(["running", "queued", "pending"]);

// A ledger entry only points at a result; once that result is older than the resumable
// window the retention sweep removes it, so the entry goes with it instead of nagging forever.
const UNDELIVERED_MAX_AGE_MS = RESUMABLE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const LEDGER_DIR_NAME = "undelivered";
const ENTRY_EXTENSION = ".json";
// The run id becomes a file name; anything outside this set would need escaping.
const SAFE_RUN_ID = /^[A-Za-z0-9_.:-]+$/;

export function undeliveredCompletionsDir(asyncDirRoot: string = DIRS.async): string {
	return path.join(asyncDirRoot, LEDGER_DIR_NAME);
}

/** One file per run id, so concurrent Pi processes on one project never overwrite each other. */
export function recordUndeliveredCompletion(entry: UndeliveredCompletion, asyncDirRoot: string = DIRS.async): void {
	if (!SAFE_RUN_ID.test(entry.runId)) return;
	try {
		writeAtomicJson(path.join(undeliveredCompletionsDir(asyncDirRoot), `${entry.runId}${ENTRY_EXTENSION}`), entry);
	} catch (error) {
		console.error(`Failed to record the undelivered completion of run '${entry.runId}':`, error);
	}
}

export function clearUndeliveredCompletion(runId: string, asyncDirRoot: string = DIRS.async): void {
	if (!SAFE_RUN_ID.test(runId)) return;
	try {
		fs.rmSync(path.join(undeliveredCompletionsDir(asyncDirRoot), `${runId}${ENTRY_EXTENSION}`), { force: true });
	} catch (error) {
		console.error(`Failed to clear the undelivered completion of run '${runId}':`, error);
	}
}

/** Corrupt entries are skipped so a damaged file cannot hide the rest of the ledger. */
export function listUndeliveredCompletions(asyncDirRoot: string = DIRS.async, now: number = Date.now()): UndeliveredCompletion[] {
	const dir = undeliveredCompletionsDir(asyncDirRoot);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const entries: UndeliveredCompletion[] = [];
	for (const name of names) {
		if (!name.endsWith(ENTRY_EXTENSION)) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
		} catch (error) {
			console.error(`Skipping an unreadable undelivered-completion entry '${path.join(dir, name)}':`, error);
			continue;
		}
		const entry = parsed as Partial<UndeliveredCompletion> | null;
		if (!entry || typeof entry !== "object") continue;
		if (typeof entry.runId !== "string" || !entry.runId) continue;
		if (typeof entry.agent !== "string" || typeof entry.sessionId !== "string" || typeof entry.status !== "string") continue;
		if (typeof entry.endedAt !== "number" || typeof entry.recordedAt !== "number") continue;
		// The retention sweep removes finished run dirs; a scanned entry that pointed at one goes with it.
		if (now - entry.endedAt > UNDELIVERED_MAX_AGE_MS || (entry.discovered === true && typeof entry.statusPath === "string" && !fs.existsSync(entry.statusPath))) {
			try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* best effort */ }
			continue;
		}
		const notifiedSessionIds = Array.isArray(entry.notifiedSessionIds) ? entry.notifiedSessionIds.filter((id): id is string => typeof id === "string") : [];
		entries.push({
			runId: entry.runId,
			agent: entry.agent,
			sessionId: entry.sessionId,
			status: entry.status,
			endedAt: entry.endedAt,
			...(typeof entry.error === "string" && entry.error ? { error: entry.error } : {}),
			...(typeof entry.resultPath === "string" && entry.resultPath ? { resultPath: entry.resultPath } : {}),
			...(typeof entry.statusPath === "string" && entry.statusPath ? { statusPath: entry.statusPath } : {}),
			...(entry.discovered === true ? { discovered: true } : {}),
			recordedAt: entry.recordedAt,
			...(notifiedSessionIds.length > 0 ? { notifiedSessionIds } : {}),
		});
	}
	return entries.sort((left, right) => left.endedAt - right.endedAt || left.runId.localeCompare(right.runId));
}

/**
 * The entries a session has not been told about at start yet. A session inherits the
 * notices its ancestors saw, so an entry flagged for an ancestor is not repeated.
 */
export function selectUnnotifiedUndelivered(
	entries: readonly UndeliveredCompletion[],
	currentSessionId: string | undefined,
	owns: (currentSessionId: string, candidateSessionId: string) => boolean,
): UndeliveredCompletion[] {
	if (!currentSessionId) return [...entries];
	return entries.filter((entry) => !(entry.notifiedSessionIds ?? []).some((id) => id === currentSessionId || owns(currentSessionId, id)));
}

/** Flags the given entries as shown to this session chain; failures only log, the notice still goes out. */
export function markUndeliveredNotified(entries: readonly UndeliveredCompletion[], sessionId: string | undefined, asyncDirRoot: string = DIRS.async): void {
	if (!sessionId) return;
	for (const entry of entries) recordUndeliveredCompletion({ ...entry, notifiedSessionIds: [...(entry.notifiedSessionIds ?? []), sessionId] }, asyncDirRoot);
}

/**
 * Finds finished runs whose result still sits in the results dir because no live session ever
 * got the completion: the result watcher only scans the current session's own files, so a run
 * orphaned by its owner's death is never delivered anywhere. Such runs are recorded in the
 * ledger; runs whose owner process is still alive are left to it, and this session's own runs
 * go through the normal replay.
 */
export function discoverUndeliveredCompletions(
	input: { resultsDir: string; currentSessionId: string | undefined; owns: (currentSessionId: string, candidateSessionId: string) => boolean },
	asyncDirRoot: string = DIRS.async,
	now: number = Date.now(),
): UndeliveredCompletion[] {
	const indexDir = path.join(input.resultsDir, RESULT_INDEX_RUNS_DIR);
	let names: string[];
	try {
		names = fs.readdirSync(indexDir);
	} catch {
		return [];
	}
	const existing = new Map(listUndeliveredCompletions(asyncDirRoot, now).map((entry) => [entry.runId, entry]));
	const found: UndeliveredCompletion[] = [];
	for (const name of names) {
		if (!name.endsWith(ENTRY_EXTENSION)) continue;
		const runId = name.slice(0, -ENTRY_EXTENSION.length);
		if (!SAFE_RUN_ID.test(runId)) continue;
		const previous = existing.get(runId);
		let indexed: Record<string, unknown>;
		try {
			indexed = JSON.parse(fs.readFileSync(path.join(indexDir, name), "utf8")) as Record<string, unknown>;
		} catch (error) {
			console.error(`Skipping an unreadable result index entry '${path.join(indexDir, name)}':`, error);
			continue;
		}
		const sessionId = indexed.sessionId;
		const asyncDir = indexed.asyncDir;
		const file = indexed.file;
		if (typeof sessionId !== "string" || typeof asyncDir !== "string" || typeof file !== "string") continue;
		const resultPath = path.join(input.resultsDir, file);
		if (!fs.existsSync(resultPath)) {
			// Delivered (the watcher removes the public file) or cleaned up: a earlier discovery is over.
			if (previous?.discovered) clearUndeliveredCompletion(runId, asyncDirRoot);
			continue;
		}
		if (input.currentSessionId && input.owns(input.currentSessionId, sessionId)) continue;
		const status = readStatusSummary(asyncDir);
		if (!status || UNDISPATCHED_STATES.has(status.state)) continue;
		if (status.ownerProcess !== undefined && checkRecordedPidLiveness(status.ownerProcess) === "alive") continue;
		const entry: UndeliveredCompletion = {
			runId,
			agent: status.agent,
			sessionId,
			status: status.state,
			endedAt: status.endedAt,
			...(status.error !== undefined ? { error: status.error } : {}),
			resultPath,
			statusPath: path.join(asyncDir, "status.json"),
			// The same finished run is found again on every scan; keep which chains were already told.
			...(previous?.endedAt === status.endedAt && previous.notifiedSessionIds ? { notifiedSessionIds: previous.notifiedSessionIds } : {}),
			discovered: true,
			recordedAt: now,
		};
		recordUndeliveredCompletion(entry, asyncDirRoot);
		found.push(entry);
	}
	return found;
}

function readStatusSummary(asyncDir: string): { state: string; agent: string; endedAt: number; error?: string; ownerProcess?: RecordedPid } | undefined {
	let status: Record<string, unknown>;
	try {
		status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	const state = typeof status.state === "string" ? status.state : "";
	if (!state) return undefined;
	const steps = Array.isArray(status.steps) ? (status.steps as Record<string, unknown>[]) : [];
	const failedStep = steps.find((step) => typeof step.error === "string" && step.error);
	const errorText = typeof status.error === "string" && status.error ? status.error : typeof failedStep?.error === "string" ? failedStep.error : undefined;
	const error = errorText ? errorHeadLine(errorText) : undefined;
	const agent = typeof steps[0]?.agent === "string" ? steps[0].agent : "unknown";
	const endedAt = typeof status.endedAt === "number" ? status.endedAt : Date.now();
	return { state, agent, endedAt, ...(error !== undefined && error ? { error } : {}), ...(isRecordedPid(status.completionOwnerProcess) ? { ownerProcess: status.completionOwnerProcess } : {}) };
}

function entryLines(entry: UndeliveredCompletion): string[] {
	const label = entry.error ? ` (${entry.error.split("\n")[0]})` : "";
	return [
		`- run: ${entry.runId}`,
		`  Agent: ${entry.agent} — ${entry.status}${label}`,
		`  Result file: ${entry.resultPath ?? "unavailable"}`,
	];
}

/** One merged notice for a session that found unclaimed results in the ledger. */
export function summarizeUndelivered(entries: readonly UndeliveredCompletion[]): string | undefined {
	if (!entries.length) return undefined;
	return [
		`Unclaimed subagent results from other sessions (${entries.length}):`,
		...entries.flatMap(entryLines),
		`View one with ${toolCall("subagent_status", { id: "<runId>" })}; adopt it with ${toolCall("subagent_resume", { id: "<runId>", message: "..." })}. The owning session will not deliver these on its own.`,
	].join("\n");
}

/** The "left by other sessions" section of a no-id subagent_status listing. */
export function formatUndeliveredStatusSection(entries: readonly UndeliveredCompletion[]): string | undefined {
	if (!entries.length) return undefined;
	return [
		"Undelivered results left by other sessions:",
		...entries.flatMap(entryLines),
	].join("\n");
}

export function undeliveredResultPath(resultsDir: string, runId: string): string {
	return resultFilePath(resultsDir, runId);
}
