/**
 * Slice-2 test 1: the ZCode follow-up target validator rejects each broken
 * target shape with the run id and the matching remedy, and accepts an intact
 * completed ZCode target. Red until zcodeFollowUpTargetError exists.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import { zcodeFollowUpTargetError } from "../../src/runs/foreground/subagent-executor.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";

const RUN_ID = "zc-follow-target";
const SESSION_ID = "sess_subagent_agent_2048286b-8064-476e-ad00-422a76979b73";
/** The runner shape status.json really carries: normalized, with adapter as an object. */
const ZCODE_RUNNER = { type: "external-cli", command: "zcode", args: [], promptDelivery: "prompt-file", adapter: { id: "zcode", version: 1, executionMode: "one-shot-prompt-file" } };

let root = "";

afterEach(() => {
	if (root) {
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		root = "";
	}
});

/** A local stand-in for the fixture's makeAgent: no pi-package imports. */
function zcAgent(runner: Record<string, unknown>, extra: { model?: string } = {}): AgentConfig {
	return {
		name: "zc",
		description: "zc agent",
		systemPrompt: "You are a test agent.",
		systemPromptMode: "replace",
		inheritGlobalContext: false,
		inheritProjectContext: false,
		inheritSkills: false,
		...extra,
		runner,
	} as AgentConfig;
}

function writeZcodeRun(): string {
	const asyncRoot = path.join(root, "runs");
	fs.mkdirSync(path.join(asyncRoot, RUN_ID), { recursive: true });
	fs.writeFileSync(path.join(asyncRoot, RUN_ID, "status.json"), JSON.stringify({
		runId: RUN_ID,
		mode: "single",
		state: "complete",
		startedAt: 100,
		endedAt: 200,
		lastUpdate: 200,
		cwd: root,
		steps: [{
			agent: "zc",
			status: "complete",
			runner: { ...ZCODE_RUNNER },
			externalProcess: { externalSessionId: SESSION_ID },
		}],
	}), "utf-8");
	return asyncRoot;
}

type Target = ReturnType<typeof resolveAsyncResumeTarget>;

function resolveTarget(): Target {
	const asyncRoot = writeZcodeRun();
	return resolveAsyncResumeTarget({ id: RUN_ID }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }, { requireSessionFile: false });
}

function patchRunner(target: Target, patch: Record<string, unknown>): void {
	target.runner = { ...(target.runner as Record<string, unknown>), ...patch } as typeof target.runner;
}

describe("zcode follow-up target validation", () => {
	it("accepts an intact completed ZCode target", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		assert.equal(target.kind, "revive");
		assert.equal(zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode" }) }), undefined);
	});

	it("rejects a non-ZCode adapter with the standing cannot-resume wording", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		patchRunner(target, { adapter: { id: "codex-exec", version: 1, executionMode: "one-shot-stdin" } });
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode" }) });
		assert.match(error ?? "", /External adapter 'codex-exec' cannot resume:/);
	});

	it("rejects a runner that is not external-cli at all", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		target.runner = { type: "pi" } as typeof target.runner;
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "pi" }) });
		assert.match(error ?? "", /do not persist Pi sessions and cannot be resumed/);
	});

	it("rejects a target that is still running", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		target.state = "running";
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode" }) });
		assert.match(error ?? "", new RegExp(RUN_ID));
		assert.match(error ?? "", /is still running/);
		assert.match(error ?? "", /subagent_resume/);
	});

	it("rejects a run recorded on another machine", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		patchRunner(target, { machine: { provider: "herdr", id: "m-1", target: "gpu-box", cwd: "/tmp" } });
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode" }) });
		assert.match(error ?? "", new RegExp(RUN_ID));
		assert.match(error ?? "", /another machine/);
		assert.match(error ?? "", /Start a new run/);
	});

	it("accepts a follow-up whose agent definition pins runner.contextWindow", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		// The overlay rides on the runtime model, so a resumed session honors it too
		// (real log evidence 2026-12-15: resumed session + contextWindow 26000 →
		// compact.auto.started contextWindow 26000). It must not be refused.
		assert.equal(zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode", contextWindow: 100000 }) }), undefined);
	});

	it("ignores a contextWindow that only a hand-patched status record carries", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		patchRunner(target, { contextWindow: 100000 });
		assert.equal(zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode" }) }), undefined);
	});

	it("rejects a follow-up whose agent now pins a different model than the session saved", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		target.model = "GLM-5.3-Flash";
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode", contextWindow: 100000 }, { model: "account:bigmodel-individual-coding-plan/GLM-5.4:low" }) });
		assert.match(error ?? "", new RegExp(RUN_ID));
		assert.match(error ?? "", /now pins model 'GLM-5\.4' but the session saved 'GLM-5\.3-Flash'/);
		assert.match(error ?? "", /Start a new run/);
	});

	it("accepts a follow-up whose agent still pins the session's model (provider prefix and thinking suffix ignored)", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		target.model = "GLM-5.3-Flash";
		assert.equal(zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode", contextWindow: 100000 }, { model: "account:bigmodel-individual-coding-plan/GLM-5.3-Flash:low" }) }), undefined);
	});

	it("rejects a run with no recorded external session id", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		delete target.externalProcess;
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode" }) });
		assert.match(error ?? "", new RegExp(RUN_ID));
		assert.match(error ?? "", /external session id/);
		assert.match(error ?? "", /Start a new run/);
	});

	it("rejects when the agent definition's runner command moved", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode", command: "zcode-2" }) });
		assert.match(error ?? "", new RegExp(RUN_ID));
		assert.match(error ?? "", /command/);
		assert.match(error ?? "", /Start a new run/);
	});

	it("rejects when the agent definition's adapter moved", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "external-cli", adapter: "zcode-writer", command: "zcode" }) });
		assert.match(error ?? "", new RegExp(RUN_ID));
		assert.match(error ?? "", /adapter/);
		assert.match(error ?? "", /Start a new run/);
	});

	it("rejects when the agent definition no longer declares an external-cli runner", () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-zcode-follow-up-"));
		const target = resolveTarget();
		const error = zcodeFollowUpTargetError({ target, baseAgentConfig: zcAgent({ type: "pi" }) });
		assert.match(error ?? "", new RegExp(RUN_ID));
		assert.match(error ?? "", /external-cli/);
		assert.match(error ?? "", /Start a new run/);
	});
});
