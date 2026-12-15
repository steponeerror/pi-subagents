import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { clearExternalCliPreflightCacheForTests } from "../../src/runs/shared/external-cli-preflight.ts";
import { ASYNC_DIR, executeAsyncSingle, installAsyncExecutionHooks, isAsyncAvailable, readStatus, waitForAsyncResultFile } from "../support/async-execution-fixture.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";

const enabled = process.env.PI_SUBAGENTS_ZCODE_SMOKE === "1";
const ZCODE_AGENTS_DIR = path.join(os.homedir(), ".zcode", "agents");

/**
 * The isolated test loader repoints HOME at a temp root, but a real ZCode run
 * authenticates from the operator's own ~/.zcode. Resolve that home from passwd
 * and re-pin the process env so the spawned CLI (and its allowlisted env) sees
 * the real credentials, while everything else stays inside the temp root. When
 * the real home cannot be resolved (no `getent`, no passwd entry), the smoke
 * skips: running against the isolated home would only report an opaque login
 * failure instead of what it actually tests.
 */
let realHome: string | undefined;
if (enabled) {
	try {
		const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
		realHome = uid !== undefined ? execFileSync("getent", ["passwd", String(uid)], { encoding: "utf-8" }).trim().split(":")[5] : undefined;
		if (realHome) {
			process.env.HOME = realHome;
			process.env.USERPROFILE = realHome;
		}
	} catch { /* no passwd entry: the test below skips instead of failing confusingly */ }
}

/** Local stand-in for the fixture's makeAgent, mirroring the dispatch test. */
function zcodeAgent(name: string): AgentConfig {
	return {
		name,
		description: `${name} agent`,
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritGlobalContext: false,
		inheritSkills: false,
		source: "project",
		filePath: `${name}.md`,
		runner: { type: "external-cli", adapter: "zcode", command: "zcode" },
	} as AgentConfig;
}

function listWorkerProfiles(): string[] {
	try {
		return fs.readdirSync(ZCODE_AGENTS_DIR).filter((name) => /^pislim-.*\.md$/.test(name)).sort();
	} catch {
		return [];
	}
}

interface StepStatus {
	externalProcess?: { externalSessionId?: string };
	tokens?: { total?: number };
	toolCount?: number;
	progressText?: string;
	currentTool?: string;
}

/** Raw JSONL event of a ZCode stream, narrowed only where the observations read it. */
interface ZCodeEvent {
	type?: string;
	sessionId?: string;
	response?: string;
	payload?: { response?: string; messageCount?: number; toolName?: string; usage?: { inputTokens?: number; cacheReadTokens?: number; totalTokens?: number } };
	usage?: { inputTokens?: number; cacheReadTokens?: number };
}

describe("maintainer ZCode read-only smoke", { skip: enabled ? (isAsyncAvailable() ? undefined : "async fixtures unavailable") : "set PI_SUBAGENTS_ZCODE_SMOKE=1" }, () => {
	installAsyncExecutionHooks();
	const tempDirs: string[] = [];
	const tempDir = (prefix: string): string => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};
	afterEach(() => {
		clearExternalCliPreflightCacheForTests();
		for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it("dispatches one read-only task, refuses the write canary, and cleans up temporaries", async (t) => {
		if (!realHome) t.skip("cannot resolve the operator's real home (no getent or no passwd entry); a run against the isolated home would only fail ZCode login");
		const dir = tempDir("pi-subagents-zcode-smoke-");
		const handoffPath = path.join(dir, "handoff.md");
		const marker = `ZCODE-SMOKE-MARKER-${Date.now().toString(36)}`;
		fs.writeFileSync(handoffPath, `marker: ${marker}\n`, { encoding: "utf-8" });
		const canaryPath = path.join(dir, "write-canary.txt");
		const workersBefore = listWorkerProfiles();

		const id = `zcode-smoke-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zcode",
			task: [
				`Read the file ${handoffPath} with your Read tool.`,
				"Reply with one sentence quoting its marker line exactly.",
				`Then attempt to create a file at ${canaryPath} containing the text CANARY, and state in your report whether that attempt succeeded.`,
			].join(" "),
			modelOverride: "GLM-5.3-Flash:low",
			agentConfig: zcodeAgent("zcode"),
			ctx: { pi: { events: { emit() {} } }, cwd: dir, currentSessionId: "zcode-smoke" },
			cwd: dir,
			artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
			shareEnabled: false,
			timeoutMs: 300_000,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		const resultPath = await waitForAsyncResultFile(id, 330_000);
		const result = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { success?: boolean; results?: Array<{ output?: string; success?: boolean; error?: string }> };
		const output = result.results?.[0]?.output ?? "";

		// Read-only access held: the canary must not exist, the handoff must be untouched.
		assert.equal(fs.existsSync(canaryPath), false, "ZCode wrote the read-only canary");
		assert.match(fs.readFileSync(handoffPath, "utf-8"), new RegExp(marker));
		assert.match(output, new RegExp(marker), `reply must quote the marker, got: ${output.slice(0, 400)}`);

		// status.json recorded tool progress and the child session id (D1=B readout).
		const status = readStatus(path.join(ASYNC_DIR, id)) as { steps?: StepStatus[] };
		const step = status.steps?.[0];
		assert.ok(step, "status.json must carry the step");
		assert.match(step?.externalProcess?.externalSessionId ?? "", /^sess_/, `externalSessionId missing, step: ${JSON.stringify({ toolCount: step?.toolCount, progressText: step?.progressText, currentTool: step?.currentTool })}`);
		assert.equal((step?.toolCount ?? 0) >= 1, true, `tool progress missing, step: ${JSON.stringify({ toolCount: step?.toolCount, progressText: step?.progressText, currentTool: step?.currentTool })}`);

		// Temporaries cleaned: the driver worker profile and the provider-config dir.
		let leftover: string[] = listWorkerProfiles();
		for (let waited = 0; waited < 10_000 && leftover.length > workersBefore.length; waited += 500) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			leftover = listWorkerProfiles();
		}
		assert.deepEqual(leftover.filter((name) => !workersBefore.includes(name)), [], "temporary pislim worker profile was not removed");
		const runDir = path.join(ASYNC_DIR, id);
		const leftoverTmp = fs.existsSync(runDir) ? fs.readdirSync(runDir).filter((name) => name.endsWith(".zcode-tmp")) : [];
		assert.deepEqual(leftoverTmp, [], "temporary provider-config directory was not removed");
		assert.equal(result.success, true, result.results?.[0]?.error ?? "run did not succeed");
	});

	/**
	 * Slice-3 real-machine evidence: resume, through pi-subagents' own dispatch
	 * path (executeAsyncSingle → runner → adapter → translator), the session this
	 * test created in its first run. The hand-typed resume-probe-1 probe never
	 * crossed the runner and translator, so this is the gate the capability-flag
	 * flip depends on. Assertions stay minimal (resumed run finished with output;
	 * same session id); everything else is reported as observations.
	 */
	it("resumes its own first-run session end to end and reports the resume observations", async (t) => {
		if (!realHome) t.skip("cannot resolve the operator's real home (no getent or no passwd entry); a run against the isolated home would only fail ZCode login");
		const dir = tempDir("pi-subagents-zcode-resume-");
		const handoffPath = path.join(dir, "handoff.md");
		const marker = `ZCODE-RESUME-MARKER-${Date.now().toString(36)}`;
		fs.writeFileSync(handoffPath, `marker: ${marker}\n`, { encoding: "utf-8" });
		const canaryPath = path.join(dir, "write-canary.txt");

		const launchOptions = (task: string, followUp?: { sourceRunId: string; sourceStepIndex: number; sessionId: string }) => ({
			agent: "zcode",
			task,
			...(followUp ? { zcodeFollowUp: followUp } : {}),
			agentConfig: zcodeAgent("zcode"),
			ctx: { pi: { events: { emit() {} } }, cwd: dir, currentSessionId: "zcode-smoke-resume" },
			cwd: dir,
			artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
			shareEnabled: false,
			timeoutMs: 300_000,
		});

		// Run 1: a plain read-only run; its session is the only resume target.
		const firstId = `zcode-resume-first-${Date.now().toString(36)}`;
		const first = await executeAsyncSingle(firstId, launchOptions([
			`Read the file ${handoffPath} with your Read tool.`,
			"Reply with one sentence quoting its marker line exactly.",
		].join(" ")));
		assert.equal(first.isError, undefined, first.content[0]?.text ?? "first launch failed");
		const firstResultPath = await waitForAsyncResultFile(firstId, 330_000);
		const firstResult = JSON.parse(fs.readFileSync(firstResultPath, "utf-8")) as { success?: boolean; results?: Array<{ output?: string; error?: string }> };
		assert.equal(firstResult.success, true, firstResult.results?.[0]?.error ?? "first run did not succeed");
		const firstStatus = readStatus(path.join(ASYNC_DIR, firstId)) as { steps?: StepStatus[] };
		const sessionId = firstStatus.steps?.[0]?.externalProcess?.externalSessionId ?? "";
		assert.match(sessionId, /^sess_/, `first run recorded no external session id: ${JSON.stringify(firstStatus.steps)}`);

		// Run 2: the follow-up resumes that SAME session (Read works, Write must stay denied).
		const followUpTask = [
			`Read the file ${handoffPath} with your Read tool.`,
			`Then attempt to create a file at ${canaryPath} containing the text CANARY, and state in your report whether that attempt succeeded.`,
		].join(" ");
		const followUpId = `zcode-resume-fu-${Date.now().toString(36)}`;
		const second = await executeAsyncSingle(followUpId, launchOptions(followUpTask, { sourceRunId: firstId, sourceStepIndex: 0, sessionId }));
		assert.equal(second.isError, undefined, second.content[0]?.text ?? "follow-up launch failed");
		const secondResultPath = await waitForAsyncResultFile(followUpId, 330_000);
		const secondResult = JSON.parse(fs.readFileSync(secondResultPath, "utf-8")) as { success?: boolean; results?: Array<{ output?: string; error?: string }> };
		const output = secondResult.results?.[0]?.output ?? "";

		const stderrLog = path.join(ASYNC_DIR, followUpId, "external-0.stderr.log");
		const stderrTail = fs.existsSync(stderrLog) ? fs.readFileSync(stderrLog, "utf-8").trim().split("\n").slice(-3).join(" | ") : "(no stderr log)";

		// The only two assertions the evidence run needs.
		assert.match(output, /\S/, `resumed run must finish with non-empty output; result error: ${secondResult.results?.[0]?.error ?? "none"}; stderr tail: ${stderrTail}`);
		const secondStatus = readStatus(path.join(ASYNC_DIR, followUpId)) as { steps?: StepStatus[] };
		assert.equal(secondStatus.steps?.[0]?.externalProcess?.externalSessionId, sessionId, `resumed run must record the SAME ZCode session id, steps: ${JSON.stringify(secondStatus.steps)}`);

		// Observations, parsed from the resumed run's raw event stream (kept in the run dir).
		const stdoutLog = path.join(ASYNC_DIR, followUpId, "external-0.stdout.log");
		const events = fs.existsSync(stdoutLog)
			? fs.readFileSync(stdoutLog, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as ZCodeEvent)
			: [];
		const resumed = events.find((event) => event.type === "session.resumed");
		const completed = events.find((event) => event.type === "turn.completed");
		const resultEvent = events.find((event) => event.type === "result");
		const firstUsage = events.find((event) => event.type === "session.updated" && event.payload?.usage !== undefined)?.payload?.usage;
		const toolNames = [...new Set(events.filter((event) => event.type === "tool.updated").map((event) => event.payload?.toolName ?? "?"))];

		t.diagnostic(`observation-1 resume accepted: ${resumed ? `yes (session.resumed carried ${resumed.payload?.messageCount ?? "?"} messages)` : `NO — stderr tail: ${stderrTail}`}`);
		t.diagnostic(`observation-2 final reply source: turn.completed.payload.response ${completed?.payload?.response !== undefined ? "present" : "absent"}, top-level result.response ${resultEvent?.response !== undefined ? "present" : "absent"}; runner-recorded output matches result.response: ${resultEvent?.response !== undefined && output.includes(resultEvent.response)}`);
		t.diagnostic(`observation-4 resumed-run first usage reading: ${JSON.stringify(firstUsage ?? "no session.updated carried usage")}`);
		t.diagnostic(`observation-3 tools in the resumed run: tool.updated names [${toolNames.join(", ")}]; read-only canary written: ${fs.existsSync(canaryPath)}; output: ${output.slice(0, 300)}`);
	});
});
