/**
 * Slice-2 test 5 (end to end): a follow-up on a completed ZCode run starts a
 * NEW run that resumes the SAME ZCode session via `--resume`, leaves the first
 * run untouched, and a repeated identical submit reports the existing run
 * instead of launching a third one.
 *
 * Red until `zcodeFollowUpRequestDigest`/`zcodeFollowUpRunId` exist and the
 * dispatch path accepts the `zcodeFollowUp` param.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { inspectActiveAsyncCapacityOwner } from "../../src/runs/background/active-async-capacity.ts";
import { clearExternalCliPreflightCacheForTests } from "../../src/runs/shared/external-cli-preflight.ts";
import { zcodeFollowUpRequestDigest, zcodeFollowUpRunId } from "../../src/runs/shared/zcode-adapter.ts";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import type { SubagentState } from "../../src/shared/types.ts";
import { ASYNC_DIR, executeAsyncSingle, installAsyncExecutionHooks, readStatus, waitForAsyncResultFile, waitForAsyncState } from "../support/async-execution-fixture.ts";
import type { AsyncStatusPayload } from "../support/async-execution-fixture.ts";
import { TEMP_ROOT_DIR } from "../../src/shared/types.ts";
import { writeNodeCommand } from "../support/node-command.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";

/**
 * The fake CLI's session id. Deliberately WITHOUT the `sess_subagent_agent_`
 * worker prefix: a plain first run is a root ZCode session, and the translator
 * records the root id as the run's external session id (worker-prefixed ids
 * classify as child sessions and are not recorded in direct mode).
 */
const ROOT_SESSION = "sess_root_zc_follow_e2e";
const HELP = "Usage: zcode [options] --prompt --cwd --mode --disallowed-tools --agent-always-background --attach --resume --no-color";
const FOLLOW_UP = "Was the handoff review correct? Check the follow-up.";

const tempDirs: string[] = [];
function tempDir(prefix = "zc-follow-e2e-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/**
 * The runner child imports its bootstrap with `process.cwd()` live (worktree.ts reads it
 * at module load), so a cwd deleted between launch and runner import crashes it with
 * `ENOENT … uv_cwd`. The executor test must therefore keep its cwd alive until the
 * follow-up run has settled; this defers those dirs to the afterEach sweep.
 */
const keepAliveDirs: string[] = [];
afterEach(() => {
	clearExternalCliPreflightCacheForTests();
	for (const dir of tempDirs.splice(0).concat(keepAliveDirs.splice(0))) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

/** A fake zcode whose real-launch behavior is a caller-supplied script body. */
function writeFakeZcode(dir: string, launchBody: string): string {
	fs.mkdirSync(dir, { recursive: true });
	return writeNodeCommand(dir, "zcode", `
		const args = process.argv.slice(1);
		if (args.includes("--version")) { process.stdout.write("4.2.0"); process.exit(0); }
		if (args.includes("--help")) { process.stdout.write(${JSON.stringify(HELP)}); process.exit(0); }
		let stdin = ""; process.stdin.on("data", (c) => { stdin += c; });
		process.stdin.on("end", () => {
			${launchBody}
		});
	`);
}

/** Fake zcode body: records its argv + prompt, then replays a resumed session.
 * `holdMs` keeps the session open after the first event so the caller can inspect
 * the run while it is still in flight. */
function resumeBody(evidence: string, holdMs = 0): string {
	return `
		const fsMod = require("node:fs");
		const argv = process.argv.slice(1);
		fsMod.appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({ argv, prompt: argv[argv.indexOf("--prompt") + 1] ?? null }) + "\\n");
		process.stdout.write(JSON.stringify({ type: "session.updated", sessionId: ${JSON.stringify(ROOT_SESSION)}, payload: {} }) + "\\n");
		setTimeout(() => {
			process.stdout.write(JSON.stringify({ type: "turn.completed", sessionId: ${JSON.stringify(ROOT_SESSION)}, payload: { response: "Resumed answer.", resultType: "success", usage: { inputTokens: 10, outputTokens: 5 } } }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "result", sessionId: ${JSON.stringify(ROOT_SESSION)}, response: "Resumed answer.", resultType: "success", usage: { inputTokens: 10, outputTokens: 5 } }) + "\\n");
			process.exit(0);
		}, ${holdMs});
	`;
}

interface LaunchRecord { argv: string[]; prompt: string | null }

function readEvidence(evidence: string): LaunchRecord[] {
	return fs.existsSync(evidence)
		? fs.readFileSync(evidence, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as LaunchRecord)
		: [];
}

interface StepStatus {
	externalProcess?: { externalSessionId?: string };
}

function readSteps(id: string): StepStatus[] {
	const status = readStatus(path.join(ASYNC_DIR, id)) as { steps?: StepStatus[] } | null;
	return status?.steps ?? [];
}

function makeAgent(name: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		name,
		description: `Test agent: ${name}`,
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritGlobalContext: false,
		inheritProjectContext: false,
		inheritSkills: false,
		...overrides,
	};
}

function zcAgent(command: string): AgentConfig {
	return makeAgent("zc", { systemPrompt: "You are a test agent.", runner: { type: "external-cli", adapter: "zcode", command, strategy: "direct" } } as never);
}

// Executor harness stand-ins, copied from test/unit/nested-control.test.ts.
function createState(): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: null,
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

function createExecutor(state: SubagentState, agents: Array<Record<string, unknown>>) {
	return createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; } } as never,
		state,
		// maxActiveAsyncRunsPerSession must be set or the capacity pool is never
		// created (an undefined limit means unlimited, and unlimited = no slot files).
		config: { maxSubagentDepth: 2, maxActiveAsyncRunsPerSession: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: false,
		tempArtifactsDir: os.tmpdir(),
		getSubagentSessionRoot: (parentSessionFile: string | null) => parentSessionFile ? path.join(path.dirname(parentSessionFile), path.basename(parentSessionFile, ".jsonl")) : os.tmpdir(),
		expandTilde: (value: string) => value,
		discoverAgents: () => ({ agents: agents as never }),
		allowMutatingManagementActions: true,
	});
}

function ctx(root: string) {
	return {
		cwd: root,
		hasUI: false,
		sessionManager: { getSessionId() { return "session-1"; }, getSessionFile() { return null; } },
		modelRegistry: { getAvailable() { return []; } },
	} as never;
}

function text(result: { content: Array<{ text?: string }> }): string {
	return result.content[0]?.text ?? "";
}

// The runner writes the result file before its final status write; the external process's
// exit (updateExternalProcess) and the runner process's own close (processTerminal.state
// "observed") can each land one more status write after even that, so anything that must
// not race the run's own bookkeeping waits for all three markers.
const settled = (status: AsyncStatusPayload): boolean => status.endedAt !== undefined && status.steps?.[0]?.externalProcess?.endedAt !== undefined && status.processTerminal?.state === "observed";

/** Waits for a launched run to settle (result file + final bookkeeping). */
async function settle(id: string): Promise<void> {
	await waitForAsyncResultFile(id, 15_000);
	await waitForAsyncState(id, settled, 15_000);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Every occupied active-async-capacity slot's owner.json, across all session pools. */
function findSlotOwnerFiles(): string[] {
	const root = path.join(TEMP_ROOT_DIR, "session-active-async-capacity");
	const found: string[] = [];
	for (const pool of fs.existsSync(root) ? fs.readdirSync(root) : []) {
		const poolDir = path.join(root, pool);
		for (const slot of fs.existsSync(poolDir) ? fs.readdirSync(poolDir) : []) {
			const owner = path.join(poolDir, slot, "owner.json");
			if (fs.existsSync(owner)) found.push(owner);
		}
	}
	return found;
}

describe("ZCode follow-up starts a new run on the same ZCode session", () => {
	installAsyncExecutionHooks();

	it("resumes the recorded session in a new run, keeps the first run intact, and deduplicates a repeat", async () => {
		const dir = tempDir();
		const evidence = path.join(dir, "argv.jsonl");
		const command = writeFakeZcode(path.join(dir, "bin"), resumeBody(evidence));
		const cwd = tempDir("zc-follow-e2e-cwd-");
		const launchOptions = (id: string, task: string, followUp?: { sourceRunId: string; sourceStepIndex: number; sessionId: string }) => ({
			agent: "zc",
			task,
			...(followUp ? { zcodeFollowUp: followUp } : {}),
			agentConfig: zcAgent(command),
			ctx: { pi: { events: { emit() {} } }, cwd, currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});

		// Run 1: a plain completed ZCode run against the fake CLI.
		const firstId = `zc-follow-first-${Date.now().toString(36)}`;
		const first = executeAsyncSingle(firstId, launchOptions(firstId, "Review the handoff and reply done."));
		assert.equal(first.isError, undefined, first.content[0]?.text ?? "first launch failed");
		await settle(firstId);
		const firstSteps = readSteps(firstId);
		const sessionId = firstSteps[0]?.externalProcess?.externalSessionId;
		assert.ok(sessionId, `first run recorded no external session id: ${JSON.stringify(firstSteps)}`);
		const status1Path = path.join(ASYNC_DIR, firstId, "status.json");
		const status1Before = fs.readFileSync(status1Path);

		// Run 2: the follow-up, under the digest-derived run id.
		const followUp = { sourceRunId: firstId, sourceStepIndex: 0, sessionId };
		const digest = zcodeFollowUpRequestDigest({ sourceRunId: firstId, sourceStepIndex: 0, sessionId, followUp: FOLLOW_UP });
		const followUpId = zcodeFollowUpRunId(digest);
		assert.notEqual(followUpId, firstId, "the follow-up must run under a NEW run id");
		const second = executeAsyncSingle(followUpId, launchOptions(followUpId, FOLLOW_UP, followUp));
		assert.equal(second.isError, undefined, second.content[0]?.text ?? "follow-up launch failed");
		assert.equal(second.details?.asyncId, followUpId);
		await settle(followUpId);

		// The second launch resumes the SAME ZCode session with the follow-up prompt.
		const records = readEvidence(evidence);
		assert.equal(records.length, 2, `expected exactly two fake-zcode launches, got ${records.length}`);
		assert.ok(!records[0]!.argv.includes("--resume"), "the first run must launch without --resume");
		const resumed = records[1]!;
		assert.ok(resumed.argv.includes("--resume"), `resumed launch must pass --resume, got: ${JSON.stringify(resumed.argv)}`);
		assert.equal(resumed.argv[resumed.argv.indexOf("--resume") + 1], sessionId);
		assert.ok(resumed.argv.includes("--prompt"), `resumed launch must pass --prompt, got: ${JSON.stringify(resumed.argv)}`);
	assert.ok((resumed.prompt ?? "").includes("You are a test agent."), "the agent system prompt travels inside the follow-up prompt");
	assert.ok((resumed.prompt ?? "").includes(FOLLOW_UP), "the follow-up text travels in the prompt");
	// The step-level zcodeFollowUp fields have no durable copy on disk (the runner
	// child deletes its config right after reading it); the `--resume` argv above
	// is their observable trail, produced solely from step.zcodeFollowUp.sessionId.
	assert.equal(readSteps(followUpId)[0]?.externalProcess?.externalSessionId, sessionId, "the resumed run records the SAME ZCode session id");

		// The first run's status is untouched byte for byte.
		const status1After = fs.readFileSync(status1Path);
		if (!status1Before.equals(status1After)) {
			const before = JSON.parse(status1Before.toString("utf-8")) as Record<string, unknown>;
			const after = JSON.parse(status1After.toString("utf-8")) as Record<string, unknown>;
			const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
			assert.fail(`the first run's status.json must stay byte-identical; differing keys: ${changed.join(", ")}\nbefore: ${status1Before.toString("utf-8").slice(0, 1500)}\nafter: ${status1After.toString("utf-8").slice(0, 1500)}`);
		}

		// Run 3: the same follow-up submitted again reports the existing run.
		const executor = createExecutor(createState(), [zcAgent(command) as unknown as Record<string, unknown>]);
		const repeated = await executor.execute("resume", { action: "resume", id: firstId, message: FOLLOW_UP }, new AbortController().signal, undefined, ctx(cwd));
		assert.equal(repeated.isError, undefined, text(repeated));
		assert.match(text(repeated), /already exists/);
		assert.equal(repeated.details?.asyncId, followUpId);
		// A launch that slipped past the dedupe guard would start asynchronously, so give the
		// fake CLI a moment to record it before asserting that nothing started.
		await pause(400);
		assert.equal(readEvidence(evidence).length, 2, "the repeated submit must not launch the fake zcode again");
	});

	it("starts the follow-up through the executor, moves the source run's capacity slot, and refuses baseRef", async () => {
		const dir = tempDir();
		const evidence = path.join(dir, "argv.jsonl");
		// The fake CLI holds each session open for a moment so the follow-up can be inspected while running.
		const command = writeFakeZcode(path.join(dir, "bin"), resumeBody(evidence, 1500));
		const cwd = tempDir("zc-follow-e2e-cwd-");
		keepAliveDirs.push(cwd, dir);
		tempDirs.splice(tempDirs.indexOf(cwd), 1);
		tempDirs.splice(tempDirs.indexOf(dir), 1);

		const firstId = `zc-follow-exec-${Date.now().toString(36)}`;
		const first = executeAsyncSingle(firstId, {
			agent: "zc",
			task: "Review the handoff and reply done.",
			agentConfig: zcAgent(command),
			ctx: { pi: { events: { emit() {} } }, cwd, currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(first.isError, undefined, first.content[0]?.text ?? "first launch failed");
		await settle(firstId);
		const sessionId = readSteps(firstId)[0]?.externalProcess?.externalSessionId;
		assert.ok(sessionId, `first run recorded no external session id: ${JSON.stringify(readSteps(firstId))}`);

		// The follow-up goes through the real resume route (target resolution, validation,
		// capacity transfer, launch) instead of a direct executeAsyncSingle call.
		const executor = createExecutor(createState(), [zcAgent(command) as unknown as Record<string, unknown>]);
		const resumed = await executor.execute("resume", { action: "resume", id: firstId, message: FOLLOW_UP }, new AbortController().signal, undefined, ctx(cwd));
		assert.equal(resumed.isError, undefined, text(resumed));
		const followUpId = zcodeFollowUpRunId(zcodeFollowUpRequestDigest({ sourceRunId: firstId, sourceStepIndex: 0, sessionId, followUp: FOLLOW_UP }));
		assert.equal(resumed.details?.asyncId, followUpId, "the executor starts the follow-up under the digest-derived run id");
		// While the follow-up is in flight it holds a capacity slot: the transfer looks for
		// the source run's slot first, and since run 1 was launched via executeAsyncSingle
		// (which acquires no slot) it falls back to a fresh acquisition for the follow-up.
		// The slot is released again when the run ends, hence the while-running assertion.
		await waitForAsyncState(followUpId, (status) => status.state === "running", 15_000);
		const followUpStatus = JSON.parse(fs.readFileSync(path.join(ASYNC_DIR, followUpId, "status.json"), "utf-8")) as { state?: string; error?: string };
		assert.equal(followUpStatus.state, "running", `the follow-up must be running while its fake session is held open, state: ${followUpStatus.state}, error: ${followUpStatus.error ?? ""}\nstatus: ${fs.readFileSync(path.join(ASYNC_DIR, followUpId, "status.json"), "utf-8").slice(0, 900)}`);
		// findSlotOwnerFiles() deliberately scans every session pool (owner files are keyed by
		// a session-id hash, and the run's status.json does not record which pool it used);
		// staleness is fine — we only need SOME slot owned by the follow-up run id.
		const followUpOwner = findSlotOwnerFiles()
			.map((file) => JSON.parse(fs.readFileSync(file, "utf-8")) as { runId?: string })
			.find((owner) => owner.runId === followUpId);
		assert.ok(followUpOwner, `the transferred slot must be owned by the follow-up run '${followUpId}', owners: ${JSON.stringify(findSlotOwnerFiles().map((file) => JSON.parse(fs.readFileSync(file, "utf-8")).runId))}`);
		await settle(followUpId);

		const records = readEvidence(evidence);
		assert.equal(records.length, 2, `expected exactly two fake-zcode launches, got ${records.length}`);
		const launch = records[1]!;
		assert.ok(launch.argv.includes("--resume"), `executor-started follow-up must pass --resume, got: ${JSON.stringify(launch.argv)}`);
		assert.equal(launch.argv[launch.argv.indexOf("--resume") + 1], sessionId);
		assert.equal(inspectActiveAsyncCapacityOwner({ sessionId: "session-1", runId: followUpId, asyncDir: path.join(ASYNC_DIR, followUpId) }).relation, "current", "the follow-up must own the transferred capacity slot");

		// baseRef is refused up front (design D5): a resumed session continues in its recorded cwd.
		const withBaseRef = await executor.execute("resume", { action: "resume", id: firstId, message: `${FOLLOW_UP} (with baseRef)`, baseRef: "master" }, new AbortController().signal, undefined, ctx(cwd));
		assert.equal(withBaseRef.isError, true, `baseRef must be refused, got: ${text(withBaseRef)}`);
		assert.match(text(withBaseRef), /baseRef/);
		await pause(400);
		assert.equal(readEvidence(evidence).length, 2, "the refused baseRef submit must not launch the fake zcode");
	});
});
