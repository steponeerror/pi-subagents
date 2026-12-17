/**
 * P1-A1: compaction visibility, budget-exceeded terminal with a report in
 * hand, structured failure summaries, and the handoff.jsonl sidecar. Built on
 * the real-machine stream captured on 2026-12-17
 * (test/unit/fixtures/zcode-compact-probe.jsonl: 4 compaction operations,
 * 3 boundaries, one compact_rapid_refill_breaker turn.failed).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createZCodeEventTranslator, type ZCodeHandoffRecord } from "../../src/runs/shared/zcode-event-translator.ts";
import { createZCodeJsonlParser, type ZCodeJsonlParser } from "../../src/runs/shared/zcode-adapter.ts";
import { runExternalCli } from "../../src/runs/shared/external-cli-runner.ts";

const fixturePath = path.join(import.meta.dirname, "fixtures/zcode-compact-probe.jsonl");
const FIXTURE_SESSION = "sess_31d352d3-f526-485a-80c7-8494d9bdd1ef";

function loadFixtureLines(): Record<string, unknown>[] {
	return fs
		.readFileSync(fixturePath, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function feedFixture(parser: { parseLine(line: string): unknown }): void {
	for (const line of fs.readFileSync(fixturePath, "utf8").trim().split("\n")) parser.parseLine(line);
}

function tempRoot(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-compact-"));
}

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sessionUpdated(payload: Record<string, unknown>): Record<string, unknown> {
	return { type: "session.updated", sessionId: FIXTURE_SESSION, payload };
}

describe("ZCode compaction visibility (P1-8)", () => {
	it("counts the 4 compaction operations and records each boundary's tokens from the real stream", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct" });
		for (const event of loadFixtureLines()) translator.handleEvent(event);
		const compaction = translator.getCompaction();
		assert.equal(compaction.count, 4);
		const withTokens = compaction.compactions.filter((entry) => entry.postCompactTokenCount !== undefined);
		assert.deepEqual(
			withTokens.map((entry) => [entry.preCompactTokenCount, entry.postCompactTokenCount, entry.truePostCompactTokenCount, entry.compactReason]),
			[
				[22527, 13070, 22205, "context_limit"],
				[30749, 35820, 19907, "context_limit"],
				[30723, 31200, 22206, "context_limit"],
			],
		);
	});

	it("emits started and done progress lines for compactions", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct" });
		const messages: string[] = [];
		for (const event of loadFixtureLines()) {
			const progress = translator.handleEvent(event);
			if (progress?.message?.includes("compaction")) messages.push(progress.message);
		}
		assert.ok(messages.some((message) => /compaction #\d+ started \(22527 tokens, context_limit\)/.test(message)), messages.join(" | "));
		assert.ok(messages.some((message) => /compaction #\d+ done: 22527 → 13070 tokens \(true 22205\)/.test(message)), messages.join(" | "));
	});

	it("classifies the compact_rapid_refill_breaker turn.failed as its own death cause while keeping the ZCode error text", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct" });
		for (const event of loadFixtureLines()) translator.handleEvent(event);
		const terminal = translator.finish();
		assert.equal(terminal?.state, "failed");
		assert.match(terminal?.error ?? "", /^Autocompact stopped because the context refilled within fewer than 3 tool turns/);
		assert.equal(translator.getCompaction().stoppedByRapidRefillBreaker, true);
	});
});

describe("ZCode usage budget terminal (P1-2)", () => {
	const SMALL_USAGE = { modelRequestCount: 1, inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
	const HUGE_USAGE = { modelRequestCount: 1, inputTokens: 60000, outputTokens: 10, totalTokens: 60010, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };

	it("keeps the run completed with the report when the budget is exceeded after the result arrived", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct", usageBudget: { tokens: { hard: 50_000 } } });
		translator.handleEvent({ type: "result", response: "final report", usage: SMALL_USAGE });
		const progress = translator.handleEvent(sessionUpdated({ stopReason: "end_turn", usage: HUGE_USAGE }));
		assert.equal(translator.getImmediateAbortTerminal(), undefined, "a report in hand must not abort the run");
		const terminal = translator.finish();
		assert.equal(terminal?.state, "completed");
		assert.equal(terminal?.output, "final report");
		assert.deepEqual((terminal as { budgetExceeded?: unknown }).budgetExceeded, { total: 60100, hardCap: 50000 });
		assert.equal((terminal as { externalSessionId?: string }).externalSessionId, FIXTURE_SESSION);
	});

	it("aborts with the session id attached when the budget is exceeded before any report exists", () => {
		const translator = createZCodeEventTranslator({ strategy: "direct", usageBudget: { tokens: { hard: 50_000 } } });
		translator.handleEvent(sessionUpdated({ stopReason: "end_turn", usage: HUGE_USAGE }));
		const abort = translator.getImmediateAbortTerminal();
		assert.equal(abort?.state, "failed");
		assert.match(abort?.error ?? "", /usage budget exceeded/);
		assert.equal(abort?.externalSessionId, FIXTURE_SESSION);
	});
});

describe("ZCode handoff sidecar (P1-5) and failure summary (P1-3)", () => {
	function createParserWithHandoff(handoffPath: string): ZCodeJsonlParser {
		return createZCodeJsonlParser({ strategy: "direct", handoffPath });
	}

	it("records tool started/completed lines, compaction boundaries, and HANDOFF lines in handoff.jsonl", () => {
		const dir = tempRoot();
		tempDirs.push(dir);
		const handoffPath = path.join(dir, "handoff.jsonl");
		const parser = createParserWithHandoff(handoffPath);
		feedFixture(parser);
		// A synthetic result carrying HANDOFF lines (the real stream's answer only reached result.response on longer runs).
		parser.parseLine(JSON.stringify({ type: "result", response: "REPORT\nHANDOFF subagent_resume run-123\nHANDOFF remember the fixture" }));
		const lines = fs.readFileSync(handoffPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
		const tools = lines.filter((line) => line.kind === "tool");
		const started = tools.filter((line) => line.status === "started");
		const ended = tools.filter((line) => line.status === "completed" || line.status === "failed");
		assert.equal(started.length, 5);
		assert.equal(ended.length, 5);
		assert.ok(started.every((line) => typeof line.tool === "string" && typeof line.target === "string" && line.target.length <= 200 && typeof line.at === "string" && typeof line.seq === "number"));
		const compactions = lines.filter((line) => line.kind === "compaction");
		assert.equal(compactions.length, 3);
		assert.deepEqual(compactions[0], { at: compactions[0]?.at, seq: compactions[0]?.seq, kind: "compaction", compactReason: "context_limit", preCompactTokenCount: 22527, postCompactTokenCount: 13070 });
		const handoff = lines.filter((line) => line.kind === "handoff");
		const requests = lines.filter((line) => line.kind === "model_request");
		assert.equal(requests.length, 8, "one line per model_request_completed in the fixture");
		assert.deepEqual(
			requests.map((line) => line.request),
			[1, 2, 3, 4, 5, 6, 7, 8],
		);
		assert.equal(requests[0]?.inputTokens, 10124);
		assert.equal(requests[0]?.cumulativeInputTokens, 10124, "the first request's running total is its own input");
		assert.equal(requests[1]?.cumulativeInputTokens, 10124 /* first */ + (requests[1]?.inputTokens as number));
		assert.deepEqual(handoff.map((line) => line.text), ["HANDOFF subagent_resume run-123", "HANDOFF remember the fixture"]);
	});

	it("gives a failed terminal a bounded plain-text summary instead of a raw stream dump", () => {
		const dir = tempRoot();
		tempDirs.push(dir);
		const handoffPath = path.join(dir, "handoff.jsonl");
		const parser = createParserWithHandoff(handoffPath);
		feedFixture(parser);
		const terminal = parser.finish();
		assert.equal(terminal?.state, "failed");
		const output = terminal?.output ?? "";
		const lineCount = output.split("\n").length;
		assert.ok(lineCount <= 20, `summary must stay within 20 lines, got ${lineCount}`);
		assert.match(output, /^error: Autocompact stopped because the context refilled/);
		assert.match(output, /full-prompt tokens across \d+ model requests/);
		assert.match(output, /compactions: 4/);
		assert.match(output, /read it in smaller chunks/);
		assert.match(output, new RegExp(FIXTURE_SESSION));
		assert.match(output, new RegExp(handoffPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	});
});

describe("external CLI runner adopts the parser's refined terminal (P1-2)", () => {
	it("re-queries finish() after an immediate abort so the session id and summary output survive", async () => {
		const dir = tempRoot();
		tempDirs.push(dir);
		const summary = "error: boom\nsession: sess_abort_target";
		const result = await runExternalCli({
			command: process.execPath,
			// Keep the process alive so the abort actually kills it mid-stream.
			args: ["-e", `process.stdout.write('{"type":"ping"}\\n'); process.stdout.write('RAWSTREAMNOISE'.repeat(100)); setInterval(() => {}, 10_000);`],
			cwd: dir,
			prompt: "x",
			asyncDir: dir,
			stepIndex: 0,
			parser: {
				parseLine() {
					return { phase: "failed", eventCount: 1, message: "boom" };
				},
				getImmediateAbortTerminal() {
					return { state: "failed" as const, error: "boom", externalSessionId: "sess_abort_target" };
				},
				finish() {
					return { state: "failed" as const, error: "boom", output: summary, externalSessionId: "sess_abort_target" };
				},
			},
		});
		assert.equal(result.parserTerminal?.state, "failed");
		assert.equal(result.externalProcess.externalSessionId, "sess_abort_target");
		assert.match(result.output, /^error: boom/);
		assert.match(result.output, /stdout log: /);
		assert.ok(!result.output.includes("RAWSTREAMNOISE"), "the parser summary must replace the raw stdout tail");
	});
});

describe("translator handoff callback plumbing", () => {
	it("emits tool lifecycle records through onHandoffRecord", () => {
		const records: ZCodeHandoffRecord[] = [];
		const translator = createZCodeEventTranslator({
			strategy: "direct",
			callbacks: { onHandoffRecord: (record) => records.push(record) },
		});
		translator.handleEvent({ type: "tool.updated", sessionId: FIXTURE_SESSION, payload: { kind: "scheduled", toolCallId: "call_1", toolName: "Read", input: { file_path: "/tmp/x" } } });
		translator.handleEvent({ type: "tool.updated", sessionId: FIXTURE_SESSION, payload: { kind: "started", toolCallId: "call_1", toolName: "Read" } });
		translator.handleEvent({ type: "tool.updated", sessionId: FIXTURE_SESSION, payload: { kind: "result", toolCallId: "call_1", result: { content: [{ type: "text", text: "ok" }] } } });
		translator.handleEvent({ type: "result", response: "HANDOFF keep this" });
		assert.deepEqual(records, [
			{ kind: "tool", tool: "Read", target: "/tmp/x", status: "started" },
			{ kind: "tool", tool: "Read", target: "/tmp/x", status: "completed" },
			{ kind: "handoff", text: "HANDOFF keep this" },
		]);
	});

	it("captures HANDOFF lines the worker prints between tool calls, before any report exists", () => {
		const records: ZCodeHandoffRecord[] = [];
		const translator = createZCodeEventTranslator({
			strategy: "direct",
			callbacks: { onHandoffRecord: (record) => records.push(record) },
		});
		// Mid-turn, one long turn: each completed model request emits a stopReason
		// session.updated whose content is the worker's text (real-machine shape,
		// 2026-12-17 acceptance foreman). A worker killed here leaves no report behind,
		// so these lines are all a successor can read.
		translator.handleEvent({ type: "session.updated", sessionId: FIXTURE_SESSION, payload: { stopReason: "tool-calls", content: "HANDOFF PR#9 | merged task-01 | abc1234 | next task-02", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
		translator.handleEvent({ type: "session.updated", sessionId: FIXTURE_SESSION, payload: { stopReason: "tool-calls", content: "HANDOFF PR#10 | merged task-02 | def5678 | next task-03", usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } } });
		assert.deepEqual(
			records.filter((record) => record.kind === "handoff"),
			[
				{ kind: "handoff", text: "HANDOFF PR#9 | merged task-01 | abc1234 | next task-02" },
				{ kind: "handoff", text: "HANDOFF PR#10 | merged task-02 | def5678 | next task-03" },
			],
		);
	});

	it("captures HANDOFF lines from the worker's own report in driver mode and logs each line once", () => {
		const records: ZCodeHandoffRecord[] = [];
		const translator = createZCodeEventTranslator({
			strategy: "driver",
			callbacks: { onHandoffRecord: (record) => records.push(record) },
		});
		translator.handleEvent({ type: "session.updated", sessionId: FIXTURE_SESSION, payload: { childSessionId: "sess_child_worker", status: "running" } });
		// The worker's turn.completed carries the report; the root's result then repeats the same text.
		translator.handleEvent({ type: "session.updated", sessionId: "sess_child_worker", payload: { stopReason: "end_turn", response: "Summary.\nHANDOFF 1 | built | /tmp/a | next step", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
		translator.handleEvent({ type: "result", response: "Summary.\nHANDOFF 1 | built | /tmp/a | next step" });
		assert.deepEqual(
			records.filter((record) => record.kind === "handoff"),
			[{ kind: "handoff", text: "HANDOFF 1 | built | /tmp/a | next step" }],
		);
	});
});
