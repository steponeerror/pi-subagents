/**
 * P1-4: the soft usage cap stops a run at a safe point instead of letting it
 * burn to the hard cap, and marks the terminal so the main session can resume
 * it with subagent_resume. Red until the soft-cap stop exists.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createZCodeEventTranslator } from "../../src/runs/shared/zcode-event-translator.ts";
import { createZCodeJsonlParser } from "../../src/runs/shared/zcode-adapter.ts";
import { zcodeFollowUpTargetError } from "../../src/runs/foreground/subagent-executor.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";

const SESSION = "sess_work_2048286b";

function usageEvent(inputTokens: number): Record<string, unknown> {
	return { type: "session.updated", sessionId: SESSION, payload: { stopReason: "end_turn", usage: { inputTokens, outputTokens: 1, totalTokens: inputTokens + 1, cacheReadTokens: 0, cacheWriteTokens: 0 } } };
}

function toolEvent(kind: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { type: "tool.updated", sessionId: SESSION, payload: { kind, toolCallId: "call_1", ...extra } };
}

function softTerminalFlags(terminal: { softBudget?: unknown } | undefined): unknown {
	return terminal?.softBudget;
}

/** A resumed run restarts the budget count in the new process; this target shape is what a soft-budget stop persists. */
const SOFT_BUDGET_TARGET = {
	runId: "zc-soft-stop",
	state: "failed" as const,
	runner: { type: "external-cli", command: "zcode", args: [], promptDelivery: "prompt-file", adapter: { id: "zcode", version: 1, executionMode: "one-shot-prompt-file" } },
	externalProcess: { externalSessionId: SESSION, softBudget: true },
};

const ZCODE_AGENT = {
	name: "zc",
	description: "zc agent",
	systemPrompt: "You are a test agent.",
	systemPromptMode: "replace",
	inheritGlobalContext: false,
	inheritProjectContext: false,
	inheritSkills: false,
	runner: { type: "external-cli", adapter: "zcode", command: "zcode" },
} as unknown as AgentConfig;

describe("ZCode soft usage budget stop (P1-4)", () => {
	it("defaults the soft cap to 80% of the default hard cap", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct" });
		const progress = translator.handleEvent(usageEvent(12_000_001));
		const abort = translator.getImmediateAbortTerminal();
		assert.equal(abort?.state, "failed");
		assert.equal(softTerminalFlags(abort), true, "the default soft cap must stop the run");
		assert.match(abort?.error ?? "", /soft cap 12000000/);
		assert.match(progress?.message ?? "", /soft/);
	});

	it("treats soft >= hard as no soft cap: only the hard cap aborts", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct", usageBudget: { tokens: { soft: 1000, hard: 1000 } } });
		translator.handleEvent(usageEvent(900));
		assert.equal(translator.getImmediateAbortTerminal(), undefined, "below the cap nothing may abort");
		translator.handleEvent(usageEvent(1500));
		const abort = translator.getImmediateAbortTerminal();
		assert.match(abort?.error ?? "", /usage budget exceeded/);
		assert.notEqual(softTerminalFlags(abort), true, "a hard abort is not a soft stop");
	});

	it("aborts immediately when the soft cap is hit with no tool in flight", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct", usageBudget: { tokens: { soft: 800, hard: 1000 } } });
		translator.handleEvent(usageEvent(900));
		const abort = translator.getImmediateAbortTerminal();
		assert.equal(abort?.state, "failed");
		assert.equal(softTerminalFlags(abort), true);
		assert.match(abort?.error ?? "", /ZCode soft budget reached: 900 full-prompt tokens > soft cap 800 \(hard cap 1000\)/);
		assert.match(abort?.error ?? "", /resume with subagent_resume/);
		assert.equal(abort?.externalSessionId, SESSION);
	});

	it("waits for the in-flight tool's result before aborting", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct", usageBudget: { tokens: { soft: 800, hard: 1000 } } });
		translator.handleEvent(toolEvent("scheduled", { toolName: "Write", input: { file_path: "/tmp/x" } }));
		translator.handleEvent(toolEvent("started", { toolName: "Write" }));
		translator.handleEvent(usageEvent(900));
		assert.equal(translator.getImmediateAbortTerminal(), undefined, "a running write must not be cut in half");
		translator.handleEvent(toolEvent("result", { result: { content: [{ type: "text", text: "written" }] } }));
		const abort = translator.getImmediateAbortTerminal();
		assert.equal(abort?.state, "failed");
		assert.equal(softTerminalFlags(abort), true);
		assert.equal(abort?.externalSessionId, SESSION);
	});

	it("lets the tool batch the crossing request asked for run to completion before stopping", () => {
		// Real-stream order (2026-12-17 acceptance run b85de65f): the per-request stop event with
		// stopReason "tool-calls" arrives before the tools are scheduled, so at the crossing nothing
		// is in flight yet; stopping there cancelled a Bash call ZCode was about to run.
		const translator = createZCodeEventTranslator({ strategy: "direct", usageBudget: { tokens: { soft: 800, hard: 1000 } } });
		translator.handleEvent({ type: "session.updated", sessionId: SESSION, payload: { stopReason: "tool-calls", usage: { inputTokens: 900, outputTokens: 1, totalTokens: 901, cacheReadTokens: 0, cacheWriteTokens: 0 } } });
		assert.equal(translator.getImmediateAbortTerminal(), undefined, "tools the request asked for are about to start: not a safe point");
		translator.handleEvent(toolEvent("scheduled", { toolName: "Bash", input: { command: "wc -l README.md" } }));
		translator.handleEvent(toolEvent("started", { toolName: "Bash" }));
		translator.handleEvent(toolEvent("result", { result: { content: [{ type: "text", text: "5" }] } }));
		assert.equal(translator.getImmediateAbortTerminal(), undefined, "the batch is not over until tool.updated batch arrives");
		const progress = translator.handleEvent({ type: "tool.updated", sessionId: SESSION, payload: { kind: "batch", toolCallIds: ["call_1"], successCount: 1, errorCount: 0 } });
		const abort = translator.getImmediateAbortTerminal();
		assert.equal(abort?.state, "failed", "stops once the batch is done");
		assert.equal(softTerminalFlags(abort), true);
		assert.match(progress?.message ?? "", /soft budget reached/);
	});

	it("also treats the next model request as the end of the expected tool batch", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct", usageBudget: { tokens: { soft: 800, hard: 1000 } } });
		translator.handleEvent({ type: "session.updated", sessionId: SESSION, payload: { stopReason: "tool-calls", usage: { inputTokens: 900, outputTokens: 1, totalTokens: 901, cacheReadTokens: 0, cacheWriteTokens: 0 } } });
		assert.equal(translator.getImmediateAbortTerminal(), undefined);
		const progress = translator.handleEvent({ type: "session.updated", sessionId: SESSION, payload: { type: "model_request_started", requestId: "r2" } });
		assert.match(progress?.message ?? "", /soft budget reached/, "a stream without batch events still stops before the next request burns tokens");
		assert.equal(softTerminalFlags(translator.getImmediateAbortTerminal()), true);
	});

	it("lets the run complete when the report is already in hand at the soft cap", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct", usageBudget: { tokens: { soft: 800, hard: 1000 } } });
		translator.handleEvent({ type: "result", response: "final report" });
		translator.handleEvent(usageEvent(900));
		assert.equal(translator.getImmediateAbortTerminal(), undefined, "a report in hand must not be aborted");
		const terminal = translator.finish();
		assert.equal(terminal?.state, "completed");
		assert.equal(terminal?.output, "final report");
	});

	it("carries the resumable summary through createZCodeJsonlParser().finish()", () => {
		const parser = createZCodeJsonlParser({ strategy: "direct", usageBudget: { tokens: { soft: 800, hard: 1000 } } });
		parser.parseLine(JSON.stringify(usageEvent(900)));
		const terminal = parser.finish();
		assert.equal(terminal?.state, "failed");
		assert.equal(softTerminalFlags(terminal as { softBudget?: unknown }), true);
		const firstLine = (terminal?.output ?? "").split("\n")[0] ?? "";
		assert.match(firstLine, /soft budget reached/);
		assert.match(terminal?.output ?? "", new RegExp(SESSION));
	});
});

describe("resume path recognizes a soft-budget stopped run", () => {
	it("accepts a failed soft-budget target for subagent_resume (resume is generic; budget counting restarts in the new process)", () => {
		assert.equal(zcodeFollowUpTargetError({ target: SOFT_BUDGET_TARGET, baseAgentConfig: ZCODE_AGENT }), undefined);
	});
});
