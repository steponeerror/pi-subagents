import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { writeAtomicJson } from "../../src/shared/atomic-json.ts";
import { stopAsyncRun } from "../../src/runs/foreground/async-stop-action.ts";
import { steerAsyncRun } from "../../src/runs/foreground/async-steering-action.ts";
import { createSteeringStatus } from "../../src/runs/background/steering.ts";
import { ASYNC_DIR, type AsyncStatus, type SubagentState } from "../../src/shared/types.ts";

function createState(): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: "session",
		asyncJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function fullRunId(tail: string): string {
	return `p1cpfx${tail}-1111-4222-8333-444444444444`;
}

function runningStatus(runId: string, state: AsyncStatus["state"] = "running"): AsyncStatus {
	return {
		runId,
		sessionId: "session",
		mode: "single",
		state,
		pid: 12345,
		cwd: os.tmpdir(),
		startedAt: Date.now(),
		lastUpdate: Date.now(),
		steps: [{ agent: "worker-0", status: "running" as const, startedAt: Date.now() }],
		steering: createSteeringStatus(),
	};
}

function writeRunDir(runId: string, status: AsyncStatus): string {
	const asyncDir = path.join(ASYNC_DIR, runId);
	fs.mkdirSync(asyncDir, { recursive: true });
	writeAtomicJson(path.join(asyncDir, "status.json"), status);
	return asyncDir;
}

function readStatusFile(asyncDir: string): AsyncStatus {
	return JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")) as AsyncStatus;
}

function stripRequestId(text: string): string {
	return text.replace(/\(request [0-9a-f-]+\)/, "(request <id>)");
}

afterEach(() => {
	for (const entry of fs.readdirSync(ASYNC_DIR)) {
		fs.rmSync(path.join(ASYNC_DIR, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
	}
});

describe("stop accepts run id prefixes resolved from disk", () => {
	it("stops a disk run via an 8-character prefix like a full id", () => {
		const runId = fullRunId("aaaa");
		writeRunDir(runId, runningStatus(runId));
		const byFullId = stopAsyncRun(createState(), runId, () => true);
		writeRunDir(runId, runningStatus(runId));
		const byPrefix = stopAsyncRun(createState(), runId.slice(0, 8), () => true);
		assert.equal(byPrefix?.isError, undefined);
		assert.equal(byPrefix?.content[0]?.type === "text" ? byPrefix.content[0].text : "", byFullId?.content[0]?.type === "text" ? byFullId.content[0].text : "");
		assert.match(byPrefix!.content[0]!.type === "text" ? byPrefix.content[0]!.text : "", new RegExp(runId));
	});

	it("returns the ambiguity error verbatim and does not stop when two runs share a prefix", () => {
		const first = fullRunId("bbbb");
		const second = fullRunId("bbcc");
		const firstDir = writeRunDir(first, runningStatus(first));
		writeRunDir(second, runningStatus(second));
		const result = stopAsyncRun(createState(), first.slice(0, 8), () => true);
		assert.equal(result?.isError, true);
		assert.equal(result?.content[0]?.type === "text" ? result.content[0].text : "", `Ambiguous async run id prefix '${first.slice(0, 8)}' matched: ${[first, second].sort().join(", ")}. Provide a longer id.`);
		assert.equal(readStatusFile(firstDir).state, "running");
	});

	it("uses the in-memory job without scanning the disk", () => {
		const runId = fullRunId("cccc");
		const prefix = runId.slice(0, 8);
		const foreignDir = writeRunDir(fullRunId("ccd0"), runningStatus(fullRunId("ccd0")));
		const state = createState();
		const memoryDir = path.join(os.tmpdir(), `p1cpfx-mem-${runId.slice(0, 8)}`);
		fs.mkdirSync(memoryDir, { recursive: true });
		writeAtomicJson(path.join(memoryDir, "status.json"), runningStatus(runId, "stopped"));
		state.asyncJobs.set(runId, { asyncId: runId, asyncDir: memoryDir, agentName: "worker", startedAt: Date.now(), updatedAt: Date.now() } as never);
		try {
			const result = stopAsyncRun(state, runId, () => true);
			assert.equal(result?.isError, true);
			assert.match(result!.content[0]!.type === "text" ? result.content[0]!.text : "", new RegExp(`No running or queued async run was found for '${runId}'`));
			assert.equal(readStatusFile(foreignDir).state, "running");
		} finally {
			fs.rmSync(memoryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
		}
	});
});

describe("steer accepts run id prefixes resolved from disk", () => {
	it("steers a disk run via an 8-character prefix like a full id", async () => {
		const runId = fullRunId("dddd");
		writeRunDir(runId, runningStatus(runId));
		const byFullId = await steerAsyncRun({ state: createState(), runId, message: "correct course", location: { asyncDir: null }, ackTimeoutMs: 200, kill: () => true });
		writeRunDir(runId, runningStatus(runId));
		const byPrefix = await steerAsyncRun({ state: createState(), runId: runId.slice(0, 8), message: "correct course", location: { asyncDir: null }, ackTimeoutMs: 200, kill: () => true });
		assert.equal(byPrefix.isError, undefined);
		// Request ids are random UUIDs; compare everything else.
		assert.equal(stripRequestId(byPrefix.content[0]?.type === "text" ? byPrefix.content[0].text : ""), stripRequestId(byFullId.content[0]?.type === "text" ? byFullId.content[0].text : ""));
		assert.equal(byPrefix.details.steering?.sourceRunId, runId);
	});

	it("returns the ambiguity error verbatim and does not queue steering when two runs share a prefix", async () => {
		const first = fullRunId("eeee");
		const second = fullRunId("eed0");
		const firstDir = writeRunDir(first, runningStatus(first));
		writeRunDir(second, runningStatus(second));
		const result = await steerAsyncRun({ state: createState(), runId: first.slice(0, 8), message: "correct course", location: { asyncDir: null }, ackTimeoutMs: 200, kill: () => true });
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", `Ambiguous async run id prefix '${first.slice(0, 8)}' matched: ${[first, second].sort().join(", ")}. Provide a longer id.`);
		assert.equal(fs.existsSync(path.join(firstDir, "control", "steer-requests")), false);
	});

	it("uses the provided live location without resolving from disk", async () => {
		const runId = fullRunId("ffff");
		const prefix = runId.slice(0, 8);
		writeRunDir(fullRunId("ff00"), runningStatus(fullRunId("ff00")));
		writeRunDir(fullRunId("ff11"), runningStatus(fullRunId("ff11")));
		const outsideDir = path.join(os.tmpdir(), `p1cpfx-live-${prefix}`);
		fs.mkdirSync(outsideDir, { recursive: true });
		writeAtomicJson(path.join(outsideDir, "status.json"), runningStatus(runId));
		try {
			const result = await steerAsyncRun({ state: createState(), runId, message: "correct course", location: { asyncDir: outsideDir }, ackTimeoutMs: 200, kill: () => true });
			assert.equal(result.isError, undefined);
			assert.equal(result.details.steering?.sourceRunId, runId);
		} finally {
			fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
		}
	});
});
