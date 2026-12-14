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
});
