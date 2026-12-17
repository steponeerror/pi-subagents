import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import registerSubagentNotify from "../../src/runs/background/notify.ts";
import { inspectSubagentStatus } from "../../src/runs/background/run-status.ts";
import { createResultDeliveryOwnership } from "../../src/runs/background/result-delivery-ownership.ts";
import { DIRS } from "../../src/shared/types.ts";
import { currentPidNamespaceScope } from "../../src/runs/background/pid-namespace.ts";
import {
	clearUndeliveredCompletion,
	discoverUndeliveredCompletions,
	formatUndeliveredStatusSection,
	listUndeliveredCompletions,
	markUndeliveredNotified,
	recordUndeliveredCompletion,
	selectUnnotifiedUndelivered,
	summarizeUndelivered,
	type UndeliveredCompletion,
} from "../../src/runs/background/undelivered-completions.ts";

const OWNER_A = "completion-owner-a";
const OWNER_B = "completion-owner-b";

function createEventBus() {
	const emitter = new EventEmitter();
	return {
		on(event: string, listener: (...args: unknown[]) => void) {
			emitter.on(event, listener);
			return () => emitter.off(event, listener);
		},
		emit(event: string, ...args: unknown[]) {
			return emitter.emit(event, ...args);
		},
	};
}

function makeNotifier(sessionId: string, ownerId: string, ledgerRoot: string) {
	const messages: unknown[] = [];
	const pi = {
		events: createEventBus(),
		isHeld: () => false,
		sendMessage(message: unknown) { messages.push(message); },
	} as unknown as Parameters<typeof registerSubagentNotify>[0];
	const state = { currentSessionId: sessionId, completionOwnerId: ownerId };
	const notifier = registerSubagentNotify(pi, state, {
		batchConfig: { enabled: false },
		ownership: createResultDeliveryOwnership(state),
		undelivered: {
			record: (entry) => recordUndeliveredCompletion(entry, ledgerRoot),
			clear: (runId) => clearUndeliveredCompletion(runId, ledgerRoot),
		},
	});
	return { notifier, messages };
}

function sampleEntry(runId: string, overrides: Partial<UndeliveredCompletion> = {}): UndeliveredCompletion {
	return {
		runId,
		agent: "worker",
		sessionId: "session-a",
		status: "completed",
		// Real epoch milliseconds: the ledger drops entries older than the retention window, so a
		// 2023 timestamp would be pruned before the test could list it.
		endedAt: Date.now() - 1_000,
		resultPath: `/tmp/results/${runId}.json`,
		statusPath: `/tmp/async/${runId}/status.json`,
		recordedAt: Date.now(),
		...overrides,
	};
}

describe("undelivered completions", () => {
	it("records a completion dropped because its session's owner process is gone while an unrelated session is open", async () => {
		const ledgerRoot = mkdtempSync(join(tmpdir(), "undelivered-"));
		try {
			// Session A's owner process P1 is dead; session B (unrelated session, not in the
			// inheritance chain) is now the only session open for this project.
			const sessionB = makeNotifier("session-b", OWNER_B, ledgerRoot);
			const accepted = await sessionB.notifier.deliver({
				id: "run-p1-dead",
				runId: "run-p1-dead",
				sessionId: "session-a",
				completionOwnerId: OWNER_A,
				agent: "worker",
				success: true,
				summary: "Done in the background",
			});
			sessionB.notifier.dispose();
			assert.equal(accepted, false);
			assert.equal(sessionB.messages.length, 0, "session B must not receive the completion itself");
			const entries = listUndeliveredCompletions(ledgerRoot);
			assert.equal(entries.length, 1);
			assert.equal(entries[0]!.runId, "run-p1-dead");
			assert.equal(entries[0]!.sessionId, "session-a");
			assert.equal(entries[0]!.agent, "worker");
			assert.equal(entries[0]!.status, "completed");
			assert.equal(entries[0]!.resultPath, join(DIRS.results, "run-p1-dead.json"));
		} finally {
			rmSync(ledgerRoot, { recursive: true, force: true });
		}
	});

	it("does not record a completion whose owner match delivers it normally", async () => {
		const ledgerRoot = mkdtempSync(join(tmpdir(), "undelivered-"));
		try {
			const sessionA = makeNotifier("session-a", OWNER_A, ledgerRoot);
			const accepted = await sessionA.notifier.deliver({
				id: "run-owned",
				runId: "run-owned",
				sessionId: "session-a",
				completionOwnerId: OWNER_A,
				agent: "worker",
				success: true,
				summary: "Delivered",
			});
			sessionA.notifier.dispose();
			assert.equal(accepted, true);
			assert.deepEqual(listUndeliveredCompletions(ledgerRoot), []);
		} finally {
			rmSync(ledgerRoot, { recursive: true, force: true });
		}
	});

	it("clears a ledger entry once the same run is delivered under send_accepted", async () => {
		const ledgerRoot = mkdtempSync(join(tmpdir(), "undelivered-"));
		try {
			const sessionB = makeNotifier("session-b", OWNER_B, ledgerRoot);
			await sessionB.notifier.deliver({
				id: "run-cleared",
				runId: "run-cleared",
				sessionId: "session-a",
				completionOwnerId: OWNER_A,
				agent: "worker",
				success: false,
				summary: "Failed",
				error: "boom",
			});
			sessionB.notifier.dispose();
			assert.equal(listUndeliveredCompletions(ledgerRoot).length, 1);
			const sessionA = makeNotifier("session-a", OWNER_A, ledgerRoot);
			const accepted = await sessionA.notifier.deliver({
				id: "run-cleared",
				runId: "run-cleared",
				sessionId: "session-a",
				completionOwnerId: OWNER_A,
				agent: "worker",
				success: false,
				summary: "Failed",
				error: "boom",
			});
			sessionA.notifier.dispose();
			assert.equal(accepted, true);
			assert.deepEqual(listUndeliveredCompletions(ledgerRoot), []);
		} finally {
			rmSync(ledgerRoot, { recursive: true, force: true });
		}
	});

	it("summarizes the ledger as one merged notice with run ids and result paths, and none when empty", () => {
		const notice = summarizeUndelivered([sampleEntry("run-notice")]);
		assert.ok(notice?.includes("run-notice"));
		assert.ok(notice?.includes("/tmp/results/run-notice.json"));
		assert.ok(notice?.includes("subagent_status"));
		assert.equal(notice?.includes("\n- run: run-notice"), true, "one merged notice, not per-run messages");
		assert.equal(summarizeUndelivered([]), undefined);
	});

	it("formats the status-list section and omits it for an empty ledger", () => {
		const section = formatUndeliveredStatusSection([sampleEntry("run-section")]);
		assert.ok(section?.includes("run-section"));
		assert.equal(formatUndeliveredStatusSection([]), undefined);
	});

	it("lists entries left by other sessions in a no-id subagent_status listing and omits the section for this session's own runs", () => {
		const ledgerRoot = mkdtempSync(join(tmpdir(), "undelivered-"));
		try {
			recordUndeliveredCompletion(sampleEntry("run-listed"), ledgerRoot);
			const listed = inspectSubagentStatus({}, { asyncDirRoot: ledgerRoot, resultsDir: ledgerRoot, state: { currentSessionId: "session-b" } as never });
			const listedText = listed.content[0]?.type === "text" ? listed.content[0].text : "";
			assert.ok(listedText.includes("Undelivered results left by other sessions"));
			assert.ok(listedText.includes("run-listed"));
			const own = inspectSubagentStatus({}, { asyncDirRoot: ledgerRoot, resultsDir: ledgerRoot, state: { currentSessionId: "session-a" } as never });
			const ownText = own.content[0]?.type === "text" ? own.content[0].text : "";
			assert.equal(ownText.includes("Undelivered results left by other sessions"), false);
		} finally {
			rmSync(ledgerRoot, { recursive: true, force: true });
		}
	});

	it("drops an entry older than the resumable retention window together with its file", () => {
		const ledgerRoot = mkdtempSync(join(tmpdir(), "undelivered-"));
		try {
			const now = Date.now();
			recordUndeliveredCompletion(sampleEntry("run-fresh", { endedAt: now - 60_000, recordedAt: now - 60_000 }), ledgerRoot);
			recordUndeliveredCompletion(sampleEntry("run-old", { endedAt: now - 91 * 24 * 60 * 60 * 1000, recordedAt: now - 91 * 24 * 60 * 60 * 1000 }), ledgerRoot);
			assert.deepEqual(listUndeliveredCompletions(ledgerRoot, now).map((entry) => entry.runId), ["run-fresh"]);
			assert.equal(fs.existsSync(join(ledgerRoot, "undelivered", "run-old.json")), false, "the stale entry file is removed");
		} finally {
			rmSync(ledgerRoot, { recursive: true, force: true });
		}
	});

	it("tells a session chain about an entry once: flagged for the session or an ancestor it inherits", () => {
		const ledgerRoot = mkdtempSync(join(tmpdir(), "undelivered-"));
		try {
			recordUndeliveredCompletion(sampleEntry("run-once"), ledgerRoot);
			recordUndeliveredCompletion(sampleEntry("run-other", { sessionId: "session-z" }), ledgerRoot);
			const all = listUndeliveredCompletions(ledgerRoot);
			// "session-child" inherits "session-a"; nothing is flagged yet, so both are fresh for anyone.
			const owns = (current: string, candidate: string) => current === "session-child" && candidate === "session-a";
			assert.deepEqual(selectUnnotifiedUndelivered(all, "session-b", owns).map((entry) => entry.runId).sort(), ["run-once", "run-other"]);
			markUndeliveredNotified(selectUnnotifiedUndelivered(all, "session-a", owns), "session-a", ledgerRoot);
			const flagged = listUndeliveredCompletions(ledgerRoot);
			assert.deepEqual(flagged.map((entry) => entry.notifiedSessionIds), [["session-a"], ["session-a"]], "both entries are flagged for session-a");
			assert.deepEqual(selectUnnotifiedUndelivered(flagged, "session-a", owns), [], "the session that saw the notice is not told again");
			assert.deepEqual(selectUnnotifiedUndelivered(flagged, "session-child", owns), [], "nor is a session that inherits it");
			assert.deepEqual(selectUnnotifiedUndelivered(flagged, "session-b", owns).map((entry) => entry.runId).sort(), ["run-once", "run-other"], "an unrelated session still hears about both");
			assert.deepEqual(selectUnnotifiedUndelivered(flagged, undefined, owns).map((entry) => entry.runId).sort(), ["run-once", "run-other"], "no session id: nothing is filtered");
		} finally {
			rmSync(ledgerRoot, { recursive: true, force: true });
		}
	});

	function orphanedRun(root: string, runId: string, status: Record<string, unknown>, options: { resultFile?: boolean; sessionId?: string } = {}): string {
		const asyncDir = join(root, "async", runId);
		const resultsDir = join(root, "results");
		mkdirSync(asyncDir, { recursive: true });
		mkdirSync(join(resultsDir, "result-index", "runs"), { recursive: true });
		writeFileSync(join(asyncDir, "status.json"), JSON.stringify({ runId, state: "complete", endedAt: Date.now() - 1_000, steps: [{ agent: "scout", status: "complete" }], ...status }), "utf8");
		const sessionId = options.sessionId ?? "session-a";
		writeFileSync(join(resultsDir, "result-index", "runs", `${runId}.json`), JSON.stringify({ version: 1, runId, sessionId, asyncDir, file: `${runId}.json`, writtenAt: Date.now() }), "utf8");
		if (options.resultFile !== false) writeFileSync(join(resultsDir, `${runId}.json`), "{}", "utf8");
		return resultsDir;
	}

	it("finds a finished run orphaned by a dead owner and clears it again once its result file is gone", () => {
		const root = mkdtempSync(join(tmpdir(), "undelivered-scan-"));
		try {
			const asyncDirRoot = join(root, "async");
			const resultsDir = orphanedRun(root, "run-orphan", {
				completionOwnerProcess: { pid: 1, pidNamespaceScope: currentPidNamespaceScope(), bootId: "00000000-0000-0000-0000-000000000000" },
			});
			const scan = { resultsDir, currentSessionId: "session-b", owns: () => false };
			const found = discoverUndeliveredCompletions(scan, asyncDirRoot, Date.now());
			assert.deepEqual(found.map((entry) => [entry.runId, entry.status, entry.agent, entry.discovered]), [["run-orphan", "complete", "scout", true]]);
			assert.deepEqual(listUndeliveredCompletions(asyncDirRoot).map((entry) => entry.runId), ["run-orphan"], "the scan records the ledger entry the session-start notice reads");
			// Told once, then found again on the next scan: the flag survives.
			markUndeliveredNotified(found, "session-b", asyncDirRoot);
			const again = discoverUndeliveredCompletions(scan, asyncDirRoot, Date.now());
			assert.deepEqual(again[0]?.notifiedSessionIds, ["session-b"]);
			rmSync(join(resultsDir, "run-orphan.json"));
			assert.deepEqual(discoverUndeliveredCompletions(scan, asyncDirRoot, Date.now()), [], "no result file, nothing unclaimed");
			assert.deepEqual(listUndeliveredCompletions(asyncDirRoot), [], "the earlier discovery is dropped with the file");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("leaves runs with a live owner, runs of this session chain, unfinished runs and runs without a result file alone", () => {
		const root = mkdtempSync(join(tmpdir(), "undelivered-scan-"));
		try {
			const asyncDirRoot = join(root, "async");
			const resultsDir = orphanedRun(root, "run-alive", { completionOwnerProcess: { pid: process.pid, pidNamespaceScope: currentPidNamespaceScope() } });
			orphanedRun(root, "run-own", {}, { sessionId: "session-b" });
			orphanedRun(root, "run-running", { state: "running" });
			orphanedRun(root, "run-noresult", {}, { resultFile: false });
			const found = discoverUndeliveredCompletions({ resultsDir, currentSessionId: "session-b", owns: (current, candidate) => current === "session-b" && candidate === "session-b" }, asyncDirRoot, Date.now());
			assert.deepEqual(found, []);
			assert.deepEqual(listUndeliveredCompletions(asyncDirRoot), []);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("skips a corrupt ledger entry instead of throwing", () => {
		const ledgerRoot = mkdtempSync(join(tmpdir(), "undelivered-"));
		try {
			recordUndeliveredCompletion(sampleEntry("run-good"), ledgerRoot);
			writeFileSync(join(ledgerRoot, "undelivered", "run-bad.json"), "{not json", "utf8");
			const entries = listUndeliveredCompletions(ledgerRoot);
			assert.deepEqual(entries.map((entry) => entry.runId), ["run-good"]);
		} finally {
			rmSync(ledgerRoot, { recursive: true, force: true });
		}
	});
});
