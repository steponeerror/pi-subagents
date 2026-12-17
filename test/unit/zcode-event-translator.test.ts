/**
 * Unit tests for the ZCode stream-json event translator, built on trimmed
 * fixtures taken from trimmed real runs archived on 2026-12-14 under
 * ~/.cache/zcode-subagent/runs (driver smoke, direct big-read, mirrored
 * child-tool copies).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createZCodeEventTranslator,
	describeZCodeToolInput,
	type ZCodeEventTranslator,
	type ZCodeExecutionStrategy,
} from "../../src/runs/shared/zcode-event-translator.ts";
import type { ChildEvent } from "../../src/runs/background/run-child-session.ts";
import type { ExternalCliParserProgress } from "../../src/runs/shared/external-cli-runner.ts";

const fixtureDir = path.join(import.meta.dirname, "../fixtures/zcode");

function loadFixture(name: string): Record<string, unknown>[] {
	return fs
		.readFileSync(path.join(fixtureDir, name), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Driver fixture session ids (from the trimmed 2026-12-14 smoke archive). */
const ROOT_SESSION = "sess_2c6afa8a-95f2-4873-b991-d261624e7776";
const CHILD_SESSION = "sess_subagent_agent_2048286b-8064-476e-ad00-422a76979b73";
const CHILD_REPORT = "Bash\nEdit\nRead\nTodoRead\nTodoWrite\nWrite\nRespondToCoordinator\nmcp__codegraph__codegraph_explore";
const DIRECT_REPORT = "90kb file: saw 981 of 1801 lines; 200kb file: saw 981 of 4001 lines.";

interface Harness {
	translator: ZCodeEventTranslator;
	events: ChildEvent[];
	feed(event: Record<string, unknown>): ExternalCliParserProgress | undefined;
	feedFixture(name: string): void;
	attempts: Array<{ model?: string; thinking?: string; contextLimit?: number }>;
}

function createHarness(strategy: ZCodeExecutionStrategy, now: () => number = Date.now, usageBudget?: { tokens?: { soft?: number; hard?: number } }, resumeSessionId?: string): Harness {
	const events: ChildEvent[] = [];
	const attempts: Harness["attempts"] = [];
	const translator = createZCodeEventTranslator({
		strategy,
		...(usageBudget !== undefined ? { usageBudget } : {}),
		...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
		callbacks: {
			onChildEvent: (event) => events.push(event),
			onAttemptStart: (attempt) => attempts.push(attempt),
		},
		now,
	});
	return {
		translator,
		events,
		attempts,
		feed: (event) => translator.handleEvent(event),
		feedFixture: (name) => {
			for (const event of loadFixture(name)) translator.handleEvent(event);
		},
	};
}

function toolScheduled(sessionId: string, toolCallId: string, toolName: string, input: Record<string, unknown>): Record<string, unknown> {
	return { type: "tool.updated", sessionId, payload: { kind: "scheduled", toolCallId, toolName, input } };
}

function toolStarted(sessionId: string, toolCallId: string, toolName: string): Record<string, unknown> {
	return { type: "tool.updated", sessionId, payload: { kind: "started", toolCallId, toolName } };
}

function toolProgress(sessionId: string, toolCallId: string, elapsedMs: number, outputBytes: number): Record<string, unknown> {
	return { type: "tool.updated", sessionId, payload: { kind: "progress", toolCallId, toolName: "Bash", elapsedMs, outputBytes } };
}

function toolResult(sessionId: string, toolCallId: string, text: string): Record<string, unknown> {
	return { type: "tool.updated", sessionId, payload: { kind: "result", toolCallId, result: { success: true, content: [{ type: "text", text }] } } };
}

function turnCompleted(sessionId: string, response: string, usage: Record<string, unknown>, resultType = "success"): Record<string, unknown> {
	return { type: "turn.completed", sessionId, payload: { response, usage, resultType } };
}

const USAGE = { modelRequestCount: 1, inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };

describe("ZCode event translator", () => {
	describe("driver-mode fixture flow", () => {
		it("separates root and child sessions and reports through the child turn", () => {
			const h = createHarness("driver");
			h.feedFixture("driver-smoke.jsonl");
			const terminal = h.translator.finish();
			assert.equal(terminal?.state, "completed");
			assert.equal(terminal.output, CHILD_REPORT);
			assert.equal((terminal as { externalSessionId?: string }).externalSessionId, CHILD_SESSION);
			assert.equal((terminal as { rootSessionId?: string }).rootSessionId, ROOT_SESSION);
			assert.ok(!terminal.output.includes("DONE"), "the launcher DONE token must never become the report");
		});

		it("translates the child tool lifecycle with toolName recovered by toolCallId", () => {
			const h = createHarness("driver");
			h.feedFixture("driver-smoke.jsonl");
			const starts = h.events.filter((e) => e.type === "tool_execution_start");
			const ends = h.events.filter((e) => e.type === "tool_execution_end");
			const toolResults = h.events.filter((e) => e.type === "message_end" && e.message?.role === "toolResult");
			// Fixture child tools: an immediate Bash error (no started), one successful
			// backgrounded Bash, and a progress-then-cancelled Bash.
			assert.deepEqual(starts.map((e) => e.toolName), ["Bash", "Bash", "Bash"]);
			assert.equal(ends.length, 4);
			assert.deepEqual(ends.map((e) => e.isError === true), [true, false, false, true]);
			assert.ok(ends.every((e) => typeof e.toolCallId === "string" && e.toolCallId.length > 0), "end events carry the toolCallId even though ZCode result events omit toolName");
			assert.equal(toolResults.length, 4);
			const failed = toolResults.find((e) => e.message?.isError === true);
			assert.match(failed?.message?.content[0]?.text ?? "", /Blocked: standalone sleep/);
			const succeeded = toolResults.find((e) => e.message?.isError === false);
			assert.match(succeeded?.message?.content[0]?.text ?? "", /Command running in background/);
			assert.equal(h.translator.getUsage().child.modelRequestCount, 1);
		});

		it("fires onAttemptStart from the work-session model selection", () => {
			const h = createHarness("driver");
			h.feedFixture("driver-smoke.jsonl");
			assert.deepEqual(h.attempts, [{ model: "GLM-5.3-Flash", thinking: "high", contextLimit: 1000000 }]);
		});

		it("counts usage per bucket with no cache double counting", () => {
			const h = createHarness("driver");
			h.feedFixture("driver-smoke.jsonl");
			const usage = h.translator.getUsage();
			assert.equal(usage.child.inputTokens, 3720);
			assert.equal(usage.child.outputTokens, 107);
			assert.equal(usage.root.inputTokens, 29756);
			assert.equal(usage.root.outputTokens, 237);
			// ZCode's usageInputTokens already includes cache hits: cacheReadTokens
			// must land in its own bucket and never be added onto inputTokens.
			assert.equal(usage.root.cacheReadTokens, 15168);
			assert.equal(usage.total.inputTokens, 3720 + 29756);
			assert.equal(usage.total.outputTokens, 107 + 237);
			const terminal = h.translator.finish() as { usage?: typeof usage };
			assert.equal(terminal.usage?.total.inputTokens, 3720 + 29756);
		});

		it("emits one assistant message_end per work-session model request", () => {
			const h = createHarness("driver");
			h.feedFixture("driver-smoke.jsonl");
			const assistant = h.events.filter((e) => e.type === "message_end" && e.message?.role === "assistant");
			const perRequest = loadFixture("driver-smoke.jsonl")
				.filter((event) => event.type === "session.updated" && typeof (event.payload as Record<string, unknown>)?.stopReason === "string");
			assert.equal(perRequest.length, 2, "fixture must carry two per-request session.updated events");
			assert.equal(assistant.length, perRequest.length, "each stopReason session.updated must produce exactly one assistant message_end");
			// Intermediate requests carry no prose; the final request carries the report.
			assert.equal(assistant[0]?.message?.content[0]?.text, "");
			assert.equal(assistant[0]?.message?.usage?.input, 3613);
			assert.equal(assistant[0]?.message?.usage?.output, 57);
			assert.equal(assistant.at(-1)?.message?.content[0]?.text, CHILD_REPORT);
			assert.equal(assistant.at(-1)?.message?.usage?.input, 107);
			assert.equal(assistant.at(-1)?.message?.usage?.output, 50);
			assert.equal(assistant.at(-1)?.message?.model, "GLM-5.3-Flash");
		});

		it("falls back to exactly one assistant message_end on an old-shape stream without per-request session.updated", () => {
			const events = loadFixture("driver-smoke.jsonl").filter((event) => {
				const payload = event.payload as Record<string, unknown> | undefined;
				return !(event.type === "session.updated" && typeof payload?.stopReason === "string");
			});
			const h = createHarness("driver");
			for (const event of events) h.feed(event);
			const assistant = h.events.filter((e) => e.type === "message_end" && e.message?.role === "assistant");
			assert.equal(assistant.length, 1);
			assert.equal(assistant[0]?.message?.content[0]?.text, CHILD_REPORT);
			assert.equal(assistant[0]?.message?.usage?.input, 3720);
			assert.equal(assistant[0]?.message?.usage?.output, 107);
		});

		it("never double counts the top-level result usage after a root turn", () => {
			const h = createHarness("driver");
			h.feedFixture("driver-smoke.jsonl");
			// The fixture already carries root turn.completed (29756) and the mirror
			// result event with the same usage; feeding the result again must not add more.
			const result = loadFixture("driver-smoke.jsonl").at(-1)!;
			h.feed(result);
			assert.equal(h.translator.getUsage().root.inputTokens, 29756);
		});

		it("counts top-level result usage only when no root turn was seen", () => {
			const h = createHarness("direct");
			h.feed({ type: "result", sessionId: ROOT_SESSION, response: "answer", usage: { inputTokens: 500, outputTokens: 5 } });
			assert.equal(h.translator.getUsage().root.inputTokens, 500);
		});
	});

	describe("mirror copies", () => {
		it("register the child session without emitting events or usage", () => {
			const h = createHarness("driver");
			for (const event of loadFixture("mirror-copy.jsonl")) h.feed(event);
			assert.equal(h.events.length, 0, "mirrored child-tool copies must not produce ChildEvents");
			assert.deepEqual(h.translator.getUsage(), {
				root: { modelRequestCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
				child: { modelRequestCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
				total: { modelRequestCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
			});
			// The registered child id is now recognized as the work session.
			h.feed(turnCompleted("sess_subagent_agent_ac59b91a-7d2c-475e-9521-73dbfefabb49", "child report", { ...USAGE }));
			const terminal = h.translator.finish();
			assert.equal(terminal?.state, "completed");
			assert.equal(terminal?.output, "child report");
			assert.equal((terminal as { externalSessionId?: string }).externalSessionId, "sess_subagent_agent_ac59b91a-7d2c-475e-9521-73dbfefabb49");
		});
	});

	describe("progress messages", () => {
		it("announces tool starts and folds finished tools back to thinking", () => {
			const h = createHarness("driver");
			h.feed({ type: "turn.started", sessionId: CHILD_SESSION, payload: {} });
			let progress = h.feed(toolScheduled(CHILD_SESSION, "t1", "Bash", { command: "sleep 25" }));
			assert.equal(progress, undefined, "scheduled alone is not progress");
			progress = h.feed(toolStarted(CHILD_SESSION, "t1", "Bash"));
			assert.match(progress?.message ?? "", /→ Bash: sleep 25/);
			assert.match(progress?.message ?? "", /req #1, 1 tools/);
			progress = h.feed(toolResult(CHILD_SESSION, "t1", "done"));
			assert.match(progress?.message ?? "", /← Bash ok · thinking/);
		});

		it("shows concurrent tool pressure while other tools remain in flight", () => {
			const h = createHarness("driver");
			h.feed(toolScheduled(CHILD_SESSION, "t1", "Read", { file_path: "/tmp/a.md" }));
			h.feed(toolStarted(CHILD_SESSION, "t1", "Read"));
			h.feed(toolScheduled(CHILD_SESSION, "t2", "Bash", { command: "wc -c big.log" }));
			const progress = h.feed(toolStarted(CHILD_SESSION, "t2", "Bash"));
			assert.match(progress?.message ?? "", /→ Bash: wc -c big\.log \(\+1 running/);
		});

		it("throttles long-running Bash progress to one message per 2 seconds", () => {
			let clock = 0;
			const h = createHarness("driver", () => clock);
			h.feed(toolScheduled(CHILD_SESSION, "t1", "Bash", { command: "make build" }));
			h.feed(toolStarted(CHILD_SESSION, "t1", "Bash"));
			clock = 100;
			const first = h.feed(toolProgress(CHILD_SESSION, "t1", 3000, 4096));
			assert.match(first?.message ?? "", /→ Bash: make build \(3s, 4\.0KB out\)/);
			clock = 1500;
			assert.equal(h.feed(toolProgress(CHILD_SESSION, "t1", 4500, 4096)), undefined, "inside the 2s throttle window");
			clock = 3000;
			const second = h.feed(toolProgress(CHILD_SESSION, "t1", 6000, 4096));
			assert.match(second?.message ?? "", /\(6s, 4\.0KB out\)/);
		});
	});

	describe("1308 quota exhaustion", () => {
		const resetMessage = "额度已用尽，将在 2026-12-15 03:30:00 重置。";

		it("aborts on model_request_failed with provider code 1308 and keeps the preflight cache", () => {
			const h = createHarness("driver");
			h.feed({
				type: "session.updated",
				sessionId: ROOT_SESSION,
				payload: { type: "model_request_failed", providerErrorCode: 1308, message: resetMessage, retryable: false },
			});
			const abort = h.translator.getImmediateAbortTerminal();
			assert.equal(abort?.state, "failed");
			assert.match(abort?.error ?? "", /1308/);
			assert.match(abort?.error ?? "", /2026-12-15 03:30:00/);
			assert.equal(abort?.preservePreflightCache, true);
			assert.equal((abort as { quotaResetAt?: string }).quotaResetAt, "2026-12-15 03:30:00");
			const terminal = h.translator.finish();
			assert.equal(terminal?.state, "failed");
			assert.equal((terminal as { quotaResetAt?: string }).quotaResetAt, "2026-12-15 03:30:00");
		});

		it("aborts on the 429 non-retryable [1308] message shape", () => {
			const h = createHarness("driver");
			h.feed({
				type: "session.updated",
				sessionId: ROOT_SESSION,
				payload: { type: "model_request_failed", statusCode: 429, retryable: false, message: "ProviderBusinessError: [1308] " + resetMessage },
			});
			assert.match(h.translator.getImmediateAbortTerminal()?.error ?? "", /1308/);
		});

		it("aborts on turn.failed carrying provider error code 1308", () => {
			const h = createHarness("driver");
			h.feed({ type: "turn.failed", sessionId: ROOT_SESSION, payload: { error: { code: "E_SHIM", attribution: { providerErrorCode: "1308" }, message: resetMessage } } });
			assert.match(h.translator.getImmediateAbortTerminal()?.error ?? "", /1308/);
		});

		it("aborts on the stderr ProviderBusinessError shape", () => {
			const h = createHarness("driver");
			const progress = h.translator.handleStderrChunk("ProviderBusinessError: [1308] quota exhausted, " + resetMessage);
			assert.match(progress?.message ?? "", /1308/);
			assert.match(h.translator.getImmediateAbortTerminal()?.error ?? "", /2026-12-15 03:30:00/);
		});

		it("only aborts when the 1308 marker starts a stderr line (P2-4)", () => {
			const h = createHarness("driver");
			assert.equal(h.translator.handleStderrChunk(`worker pasted a log mentioning ProviderBusinessError: [1308] ${resetMessage} mid-line`), undefined);
			assert.equal(h.translator.getImmediateAbortTerminal(), undefined, "a mid-line quotation must not kill the run");
			// A real marker on its own line — even arriving after unrelated output and
			// straddling a chunk boundary — still aborts.
			assert.equal(h.translator.handleStderrChunk("other noise\nProviderBusiness"), undefined);
			const progress = h.translator.handleStderrChunk(`Error: [1308] quota exhausted, ${resetMessage}`);
			assert.match(progress?.message ?? "", /1308/);
			assert.match(h.translator.getImmediateAbortTerminal()?.error ?? "", /2026-12-15 03:30:00/);
		});

		it("never aborts when a tool result merely quotes 1308", () => {
			const h = createHarness("driver");
			h.feed(toolScheduled(CHILD_SESSION, "q1", "Read", { file_path: "/tmp/doc.txt" }));
			h.feed(toolStarted(CHILD_SESSION, "q1", "Read"));
			h.feed(toolResult(CHILD_SESSION, "q1", "历史费率 1308 条，将在 2026-12-15 03:30:00 重置。"));
			assert.equal(h.translator.getImmediateAbortTerminal(), undefined);
			h.feed(turnCompleted(CHILD_SESSION, "quoted fine", { ...USAGE }));
			assert.equal(h.translator.finish()?.state, "completed");
			assert.equal(h.translator.handleStderrChunk("plain log line mentioning 1308 plans"), undefined);
		});

		it("fails the run on an ordinary turn.failed without cache preservation", () => {
			const h = createHarness("driver");
			h.feed({ type: "turn.failed", sessionId: ROOT_SESSION, payload: { error: { code: "E_NET", message: "connection reset" } } });
			assert.equal(h.translator.getImmediateAbortTerminal()?.preservePreflightCache, undefined);
			const terminal = h.translator.finish();
			assert.equal(terminal?.state, "failed");
			assert.equal(terminal?.error, "connection reset");
		});
	});

	describe("usage budget (full-prompt tokens)", () => {
		it("stops at the soft cap (P1-4) and only reaches the hard cap when soft >= hard", () => {
			const h = createHarness("driver", Date.now, { tokens: { soft: 100, hard: 500 } });
			const softProgress = h.feed({ type: "session.updated", sessionId: CHILD_SESSION, payload: { stopReason: "end_turn", usage: { inputTokens: 150, outputTokens: 5 } } });
			assert.match(softProgress?.message ?? "", /soft budget reached/, "the soft overrun stops the run");
			const abort = h.translator.getImmediateAbortTerminal();
			assert.equal(abort?.state, "failed", "a soft overrun with no tool in flight aborts immediately");
			assert.equal(abort?.softBudget, true);
			assert.match(abort?.error ?? "", /soft cap 100/);
			assert.match(abort?.error ?? "", /resume with subagent_resume/);
			const terminal = h.translator.finish();
			assert.equal(terminal?.state, "failed");
			assert.match(terminal?.error ?? "", /soft budget reached/i);

			const hardOnly = createHarness("driver", Date.now, { tokens: { soft: 500, hard: 500 } });
			hardOnly.feed({ type: "session.updated", sessionId: CHILD_SESSION, payload: { stopReason: "end_turn", usage: { inputTokens: 150, outputTokens: 5 } } });
			assert.equal(hardOnly.translator.getImmediateAbortTerminal(), undefined, "soft >= hard means no soft cap");
			hardOnly.feed({ type: "session.updated", sessionId: CHILD_SESSION, payload: { stopReason: "end_turn", usage: { inputTokens: 250, outputTokens: 5 } } });
			assert.equal(hardOnly.translator.getImmediateAbortTerminal(), undefined, "still below the hard cap");
			hardOnly.feed({ type: "session.updated", sessionId: CHILD_SESSION, payload: { stopReason: "end_turn", usage: { inputTokens: 250, outputTokens: 5 } } });
			const hardAbort = hardOnly.translator.getImmediateAbortTerminal();
			assert.match(hardAbort?.error ?? "", /usage budget/i);
			assert.match(hardAbort?.error ?? "", /650/);
			assert.equal(hardAbort?.state, "failed");
			assert.notEqual(hardAbort?.softBudget, true, "a hard abort is not a soft stop");
		});

		it("counts full-prompt tokens only: cache hits are inside inputTokens, never added", () => {
			const h = createHarness("driver", Date.now, { tokens: { soft: 200, hard: 200 } });
			h.feed({ type: "session.updated", sessionId: CHILD_SESSION, payload: { stopReason: "end_turn", usage: { inputTokens: 180, cacheReadTokens: 170, outputTokens: 5 } } });
			assert.equal(h.translator.getImmediateAbortTerminal(), undefined, "cacheReadTokens must not be stacked onto inputTokens");
			h.feed({ type: "session.updated", sessionId: CHILD_SESSION, payload: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 5 } } });
			assert.match(h.translator.getImmediateAbortTerminal()?.error ?? "", /210/);
		});

		it("reports the non-cached part as the assistant usage input, so pi's status line matches a native run", () => {
			const h = createHarness("driver");
			h.feed({ type: "session.updated", sessionId: CHILD_SESSION, payload: { stopReason: "end_turn", usage: { inputTokens: 180, cacheReadTokens: 170, outputTokens: 5 } } });
			const assistant = h.events.filter((e) => e.type === "message_end" && e.message?.role === "assistant");
			assert.equal(assistant.at(-1)?.message?.usage?.input, 10, "inputTokens includes cache hits; pi counts fresh input only");
			assert.equal(assistant.at(-1)?.message?.usage?.cacheRead, 170);
			assert.equal(assistant.at(-1)?.message?.usage?.output, 5);
			// The usage-budget guard keeps the full-prompt reading of the same record.
			assert.equal(h.translator.getUsage().child.inputTokens, 180);
		});

		it("rejects an unsupported toolBudget instead of silently ignoring it", async () => {
			const { toolBudgetUnsupportedError } = await import("../../src/runs/shared/zcode-event-translator.ts");
			assert.match(toolBudgetUnsupportedError({ requests: 5 }), /unsupported/i);
		});
	});

	describe("report selection", () => {
		it("prefers the child report over the root Agent result and the final result", () => {
			const h = createHarness("driver");
			h.feed(turnCompleted(CHILD_SESSION, "child says hi", { ...USAGE }));
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "scheduled", toolCallId: "agent1", toolName: "Agent", input: {} } });
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "result", toolCallId: "agent1", result: { success: true, content: [{ type: "text", text: "agent frame text" }] } } });
			h.feed({ type: "result", sessionId: ROOT_SESSION, response: "DONE", usage: { ...USAGE } });
			assert.equal(h.translator.finish()?.output, "child says hi");
		});

		it("falls back to the root Agent result content when the child report is empty", () => {
			const h = createHarness("driver");
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "scheduled", toolCallId: "agent1", toolName: "Agent", input: {} } });
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "result", toolCallId: "agent1", result: { success: true, content: [{ type: "text", text: "agent frame text" }] } } });
			h.feed(turnCompleted(ROOT_SESSION, "DONE", { ...USAGE }));
			h.feed({ type: "result", sessionId: ROOT_SESSION, response: "DONE", usage: { ...USAGE } });
			assert.equal(h.translator.finish()?.output, "agent frame text");
		});

		it("uses the final result when it is a real answer and fails on a bare DONE", () => {
			const withAnswer = createHarness("driver");
			withAnswer.feed({ type: "result", sessionId: ROOT_SESSION, response: "the actual answer", usage: { ...USAGE } });
			assert.equal(withAnswer.translator.finish()?.output, "the actual answer");

			const doneOnly = createHarness("driver");
			doneOnly.feed({ type: "result", sessionId: ROOT_SESSION, response: "DONE", usage: { ...USAGE } });
			const terminal = doneOnly.translator.finish();
			assert.equal(terminal?.state, "failed");
			assert.match(terminal?.error ?? "", /without a child report/);
		});

		it("fails when the child turn ended unsuccessfully", () => {
			const byResultType = createHarness("driver");
			byResultType.feed(turnCompleted(CHILD_SESSION, "partial output", { ...USAGE }, "cancelled"));
			assert.match(byResultType.translator.finish()?.error ?? "", /child worker failed/);

			const byEndStatus = createHarness("driver");
			byEndStatus.feed({ type: "session.updated", sessionId: ROOT_SESSION, payload: { childSessionId: CHILD_SESSION, status: "failed" } });
			byEndStatus.feed(turnCompleted(CHILD_SESSION, "so-called report", { ...USAGE }));
			assert.match(byEndStatus.translator.finish()?.error ?? "", /failure/);

			const byAgentResult = createHarness("driver");
			byAgentResult.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "scheduled", toolCallId: "agent1", toolName: "Agent", input: {} } });
			byAgentResult.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "error", toolCallId: "agent1", error: { message: "agent blew up" } } });
			assert.match(byAgentResult.translator.finish()?.error ?? "", /Agent call failed/);
		});
	});

	describe("direct mode", () => {
		it("treats the root session as the worker and reports its answer", () => {
			const h = createHarness("direct");
			h.feedFixture("direct-bigread.jsonl");
			const terminal = h.translator.finish();
			assert.equal(terminal?.state, "completed");
			assert.equal(terminal?.output, DIRECT_REPORT);
			assert.equal((terminal as { externalSessionId?: string }).externalSessionId, "sess_975d8ee7-b449-4d66-921c-6825bdea105d");
			assert.equal((terminal as { rootSessionId?: string }).rootSessionId, "sess_975d8ee7-b449-4d66-921c-6825bdea105d");
			assert.equal(h.translator.getUsage().root.inputTokens, 96430);
			assert.ok(h.events.some((e) => e.type === "message_end" && e.message?.role === "assistant" && e.message?.content[0]?.text === DIRECT_REPORT));
			assert.ok(h.events.some((e) => e.type === "tool_execution_start" && e.toolName === "Read"));
		});

		it("fails closed with undefined when no report ever arrives", () => {
			const h = createHarness("direct");
			h.feed({ type: "turn.started", sessionId: ROOT_SESSION, payload: {} });
			assert.equal(h.translator.finish(), undefined);
		});

		// 2026-12-15: in direct mode the root session IS the worker, so a root tool result must
		// close the in-flight call like any worker result. Before the fix every root tool stayed
		// "open" forever, and the runner raised needs_attention (tool_open_threshold) for each
		// one of them.
		it("closes each root tool call when its result arrives", () => {
			const h = createHarness("direct");
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "scheduled", toolCallId: "call_a", toolName: "Bash", input: { command: "echo a" } } });
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "started", toolCallId: "call_a", toolName: "Bash" } });
			const closed = h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "result", toolCallId: "call_a", result: { success: true, content: [{ type: "text", text: "a" }] } } });
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "scheduled", toolCallId: "call_b", toolName: "Read", input: { file_path: "/x" } } });
			const next = h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "started", toolCallId: "call_b", toolName: "Read" } });

			const ends = h.events.filter((e) => e.type === "tool_execution_end");
			assert.deepEqual(ends.map((e) => e.toolCallId), ["call_a"]);
			assert.equal(ends[0].isError, false);
			const results = h.events.filter((e) => e.type === "message_end" && e.message?.role === "toolResult");
			assert.deepEqual(results.map((e) => e.message.toolCallId), ["call_a"]);
			assert.equal(results[0].message.content[0].text, "a");
			assert.match(closed?.message ?? "", /Bash ok/);
			// call_a is closed, so only call_b itself is in flight: no "+1 running" suffix.
			assert.doesNotMatch(next?.message ?? "", /running/);
		});

		it("marks a failed root tool call as an error", () => {
			const h = createHarness("direct");
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "scheduled", toolCallId: "call_bad", toolName: "Bash", input: { command: "false" } } });
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "started", toolCallId: "call_bad", toolName: "Bash" } });
			h.feed({ type: "tool.updated", sessionId: ROOT_SESSION, payload: { kind: "error", toolCallId: "call_bad", error: { message: "exit 1" } } });
			const ends = h.events.filter((e) => e.type === "tool_execution_end");
			assert.deepEqual(ends.map((e) => [e.toolCallId, e.isError]), [["call_bad", true]]);
		});

		it("pairs every root tool start with an end on the direct fixture", () => {
			const h = createHarness("direct");
			h.feedFixture("direct-bigread.jsonl");
			const starts = h.events.filter((e) => e.type === "tool_execution_start");
			const ends = h.events.filter((e) => e.type === "tool_execution_end");
			assert.ok(starts.length > 0);
			assert.deepEqual(ends.map((e) => e.toolCallId), starts.map((e) => e.toolCallId));
		});

		// Slice-11 review P2-2: the per-request path was only covered on driver streams.
		it("emits one assistant message per root model request, and none extra at turn end", () => {
			const h = createHarness("direct");
			h.feed({ type: "session.updated", sessionId: ROOT_SESSION, payload: { stopReason: "tool-calls", usage: USAGE, modelId: "GLM-5.4" } });
			h.feed({ type: "session.updated", sessionId: ROOT_SESSION, payload: { stopReason: "stop", usage: { ...USAGE, inputTokens: 120, totalTokens: 130 }, content: "Done: all good" } });
			h.feed(turnCompleted(ROOT_SESSION, "Done: all good", { ...USAGE, modelRequestCount: 2, inputTokens: 220, totalTokens: 240 }));
			const assistantEnds = h.events.filter((e) => e.type === "message_end" && e.message?.role === "assistant");
			assert.deepEqual(assistantEnds.map((e) => e.message.content[0]?.text), ["", "Done: all good"]);
			assert.deepEqual(assistantEnds.map((e) => e.message.usage?.input), [100, 120]);
			assert.equal(h.translator.finish()?.output, "Done: all good");
		});

		// Slice-11 review P2-1: a session that is not the work session must not touch the
		// per-request flag, or the real turn end emits a second (duplicate) message.
		it("does not let a non-work session's turn end re-arm the fallback message", () => {
			const h = createHarness("direct");
			h.feed({ type: "session.updated", sessionId: ROOT_SESSION, payload: { stopReason: "stop", usage: USAGE, content: "only reply" } });
			h.feed(turnCompleted(CHILD_SESSION, "a session ZCode itself spawned", USAGE));
			h.feed(turnCompleted(ROOT_SESSION, "only reply", USAGE));
			const assistantEnds = h.events.filter((e) => e.type === "message_end" && e.message?.role === "assistant");
			assert.equal(assistantEnds.length, 1);
			assert.equal(h.translator.finish()?.output, "only reply");
		});
	});

	describe("resume mode", () => {
		it("treats a child-prefixed session as the work session when resuming it", () => {
			const h = createHarness("direct", Date.now, undefined, CHILD_SESSION);
			// Design risk 1: tool events for the resumed session must be translated, not dropped.
			h.feed(toolStarted(CHILD_SESSION, "call_resume", "Bash"));
			h.feed(toolResult(CHILD_SESSION, "call_resume", "resume-probe-ok"));
			h.feed(turnCompleted(CHILD_SESSION, "Reviewed again: still correct.", USAGE));
			const starts = h.events.filter((event: { type?: string; toolCallId?: string }) => event.type === "tool_execution_start");
			assert.deepEqual(starts.map((event: { toolCallId?: string }) => event.toolCallId), ["call_resume"]);
			const ends = h.events.filter((event: { type?: string; toolCallId?: string }) => event.type === "tool_execution_end");
			assert.deepEqual(ends.map((event: { toolCallId?: string }) => event.toolCallId), ["call_resume"]);
			const terminal = h.translator.finish();
			assert.equal(terminal?.state, "completed");
			assert.equal(terminal?.output, "Reviewed again: still correct.");
			assert.equal((terminal as { externalSessionId?: string }).externalSessionId, CHILD_SESSION);
		});

		it("refuses a driver-strategy launch that carries resumeSessionId", () => {
			assert.throws(() => createZCodeEventTranslator({ strategy: "driver", resumeSessionId: CHILD_SESSION }), /resume/i);
		});

		it("does not mention a launcher in the turn-end progress of a direct run", () => {
			const h = createHarness("direct");
			const progress = h.feed(turnCompleted(ROOT_SESSION, "Done", USAGE));
			assert.equal(progress?.phase, "completing");
			assert.doesNotMatch(progress?.message ?? "", /launcher/);
		});
	});

	describe("oversized line accounting", () => {
		it("closes a skipped oversized tool with a placeholder result and gentle progress", () => {
			const h = createHarness("driver");
			const progress = h.translator.endSkippedOversizedTool("call_big", 900_000);
			assert.equal(progress.phase, "tool");
			assert.match(progress.message ?? "", /900000 bytes/);
			const again = h.translator.endSkippedOversizedTool("call_other", 400_000);
			assert.match(again.message ?? "", /2 skipped/);
			const ends = h.events.filter((event: { type?: string; toolCallId?: string }) => event.type === "tool_execution_end");
			assert.deepEqual(ends.map((event: { toolCallId?: string }) => event.toolCallId), ["call_big", "call_other"]);
			const results = h.events.filter((event: { type?: string; message?: { role?: string; isError?: boolean; content?: Array<{ text?: string }> } }) => event.type === "message_end" && event.message?.role === "toolResult");
			assert.match(results[0]?.message?.content?.[0]?.text ?? "", /oversized line skipped \(900000 bytes\)/);
		});
	});

	describe("describeZCodeToolInput", () => {
		it("summarizes the common tool inputs on one line", () => {
			assert.equal(describeZCodeToolInput("Bash", { command: "wc -c a\nb" }), "wc -c a b");
			assert.equal(describeZCodeToolInput("Read", { file_path: "/tmp/x.md" }), "/tmp/x.md");
			assert.equal(describeZCodeToolInput("Grep", { pattern: "foo", path: "/repo" }), "foo in /repo");
			assert.equal(describeZCodeToolInput("mcp__codegraph__codegraph_explore", { query: "how does X work" }), "how does X work");
			assert.equal(describeZCodeToolInput("RespondToCoordinator", { summary: "done" }), "done");
			assert.equal(describeZCodeToolInput("Unknown", { zebra: "fallback" }), JSON.stringify({ zebra: "fallback" }));
			assert.equal(describeZCodeToolInput("Unknown", undefined), "");
			const long = "x".repeat(300);
			assert.equal(describeZCodeToolInput("Read", { file_path: long }).length, 160);
		});
	});
});
