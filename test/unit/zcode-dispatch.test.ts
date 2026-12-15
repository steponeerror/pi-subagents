/**
 * Dispatch-path tests for the native ZCode adapters.
 *
 * The runner-hook tests drive the real `runExternalCli` against a fake `zcode`
 * (slice 1's approach), so the parser hooks (`temporaryFiles`, eager temporary
 * directories, the 1308 immediate abort, and the ephemeral delta line budget)
 * are proven at the seam where the dispatch layer consumes them. The dispatch
 * and end-to-end sections below drive the real step builder and runner.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { BUILTIN_AGENT_NAMES } from "../../src/agents/builtin-names.ts";
import { discoverAgentsAll } from "../../src/agents/agents.ts";
import { CODE_OWNED_EXTERNAL_CLI_ADAPTER_IDS, isCodeOwnedExternalCliAdapterId, resolveExternalCliRunnerStatus, validateCodeOwnedProfileRunner } from "../../src/runs/shared/external-cli-contract.ts";
import { formatHerdrMachineRunnerUnsupported } from "../../src/runs/shared/herdr-machine.ts";
import { mapPiToolToZCode, resolveZCodeLaunch, resolveZCodeOverride, type ZCodeOverride } from "../../src/runs/shared/zcode-adapter.ts";
import { DEFAULT_CONTROL_CONFIG } from "../../src/runs/shared/subagent-control.ts";
import { runExternalCli } from "../../src/runs/shared/external-cli-runner.ts";
import { clearExternalCliPreflightCacheForTests } from "../../src/runs/shared/external-cli-preflight.ts";
import { buildAsyncRunnerSteps } from "../../src/runs/background/async-execution.ts";
import { ASYNC_DIR, executeAsyncSingle, installAsyncExecutionHooks, readStatus, waitForAsyncResultFile } from "../support/async-execution-fixture.ts";
import { writeNodeCommand } from "../support/node-command.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";

/** A local stand-in for the fixture's makeAgent: no pi-package imports. */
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

/** Polls status.json until step 0 reaches `state`; the fake CLI launch (preflight) takes a moment. */
async function waitForStepState(id: string, state: string, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const status = readStatus(path.join(ASYNC_DIR, id)) as { steps?: Array<{ status?: string }> } | null;
		if (status?.steps?.[0]?.status === state) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

const tempDirs: string[] = [];
function tempDir(prefix = "zcode-dispatch-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}
afterEach(() => {
	clearExternalCliPreflightCacheForTests();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const HELP = "Usage: zcode [options] --prompt --cwd --mode --disallowed-tools --agent-always-background --attach --resume --no-color";

/** Same trimmed fixture id as the translator tests: a worker session from a previous run. */
const CHILD_SESSION = "sess_subagent_agent_2048286b-8064-476e-ad00-422a76979b73";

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

/** Run the fake CLI through the real runner using a resolved ZCode launch. */
async function runLaunch(dir: string, command: string, options: {
	launchBody: string;
	override?: ZCodeOverride;
	commandPrefixArgs?: string[];
	resumeSessionId?: string;
	onProcess?: (process: import("../../src/shared/types.ts").ExternalProcessStatus) => void;
} ): Promise<Awaited<ReturnType<typeof runExternalCli>>> {
	const asyncDir = path.join(dir, "async");
	fs.mkdirSync(asyncDir, { recursive: true });
	const launch = resolveZCodeLaunch({
		inheritProjectContext: false,
		adapter: "zcode",
		command,
		cwd: dir,
		prompt: "<System instructions>\nTest.\n\n<Task>\nDo the thing.",
		asyncDir,
		stepIndex: 0,
		...(options.override ? { override: options.override } : {}),
		...(options.resumeSessionId !== undefined ? { resumeSessionId: options.resumeSessionId } : {}),
		...(options.commandPrefixArgs ? { commandPrefixArgs: options.commandPrefixArgs } : {}),
		env: process.env,
	});
	return runExternalCli(omitUndefined({
		command: launch.command,
		args: launch.args,
		cwd: dir,
		prompt: launch.prompt,
		asyncDir,
		stepIndex: 0,
		environment: launch.environment,
		preflight: launch.preflight,
		parser: launch.parser,
		promptFilePath: launch.promptFilePath,
		temporaryDirectories: launch.temporaryDirectories,
		temporaryFiles: launch.temporaryFiles,
		...(options.onProcess ? { onProcess: options.onProcess } : {}),
	}));
}

function omitUndefined<T extends object>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

describe("runExternalCli ZCode runner hooks", () => {
	it("deletes the temporary driver profile and keeps the prompt on stdin", async () => {
		const dir = tempDir();
		const userAgentsDir = path.join(dir, "user-agents");
		const stdinCapture = path.join(dir, "stdin-capture.txt");
		const command = writeFakeZcode(path.join(dir, "bin"), `
			require("node:fs").appendFileSync(${JSON.stringify(stdinCapture)}, stdin);
			process.stdout.write(JSON.stringify({ type: "result", response: "done", usage: {} }) + "\\n");
			process.exit(0);
		`);
		// Resolve the launch with the test-only agents dir so the profile lands here.
		const asyncDir = path.join(dir, "async");
		fs.mkdirSync(asyncDir, { recursive: true });
		const launch = resolveZCodeLaunch({
			inheritProjectContext: false,
			adapter: "zcode",
			command,
			cwd: dir,
			prompt: "<System instructions>\nTest.\n\n<Task>\nDo the thing.",
			asyncDir,
			stepIndex: 0,
			userAgentsDir,
			env: process.env,
		});
		assert.equal(launch.temporaryFiles.length, 1);
		const ran = await runExternalCli({
			command: launch.command,
			args: launch.args,
			cwd: dir,
			prompt: launch.prompt,
			asyncDir,
			stepIndex: 0,
			environment: launch.environment,
			preflight: launch.preflight,
			parser: launch.parser,
			promptFilePath: launch.promptFilePath,
			temporaryDirectories: launch.temporaryDirectories,
			temporaryFiles: launch.temporaryFiles,
		});
		assert.equal(ran.exitCode, 0, ran.error ?? "run failed");
		assert.equal(fs.existsSync(launch.temporaryFiles[0]!), false, "the temporary driver profile must be deleted after the run");
		// Driver mode: stdin carries the launcher prompt (profile name), never the task body.
		const stdinDelivered = fs.readFileSync(stdinCapture, "utf-8");
		assert.match(stdinDelivered, /subagent_type: "pislim-/);
		assert.doesNotMatch(stdinDelivered, /<System instructions>/);
	});

	it("accepts pre-created temporaryDirectories (the adapter writes provider-config before launch)", async () => {
		const dir = tempDir();
		const command = writeFakeZcode(path.join(dir, "bin"), `
			process.stdout.write(JSON.stringify({ type: "result", response: "done", usage: {} }) + "\\n");
		`);
		const ran = await runLaunch(dir, command, { override: { selection: { providerId: "prov:test", modelId: "GLM-5.4", reasoningLevel: "low" }, model: "GLM-5.4" } });
		assert.equal(ran.exitCode, 0, ran.error ?? "run failed");
	});

	it("kills the process immediately on a non-retryable 1308 quota failure and records the reset time", async () => {
		const dir = tempDir();
		const command = writeFakeZcode(path.join(dir, "bin"), `
			process.stdout.write(JSON.stringify({ type: "session.updated", sessionId: "sess_root", payload: { type: "model_request_failed", providerErrorCode: "1308", retryable: false, message: "ProviderBusinessError: [1308] quota 将在 2026-12-15 05:00:00 重置" } }) + "\\n");
			setInterval(() => {}, 1000);
		`);
		let childPid: number | undefined;
		const ran = await Promise.race([
			runLaunch(dir, command, { onProcess: (process) => { childPid = process.pid; } }),
			new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
		]);
		if (ran === "timeout") {
			// Pre-implementation red: nothing aborts the run; kill the straggler.
			if (childPid !== undefined) { try { process.kill(-childPid, "SIGKILL"); } catch { /* already gone */ } }
			assert.fail("the 1308 terminal must abort the run instead of hanging");
		}
		assert.equal(ran.exitCode, 1);
		assert.match(ran.error ?? "", /1308/);
		assert.match(ran.error ?? "", /2026-12-15 05:00:00/);
		assert.equal(ran.externalProcess.quotaResetAt, "2026-12-15 05:00:00");
	});

	it("closes an oversized tool.updated line with a placeholder instead of failing the run (P1-2)", async () => {
		const dir = tempDir();
		const childEvents: Array<{ type?: string; toolCallId?: string; message?: { isError?: boolean; content?: Array<{ text?: string }> } }> = [];
		const asyncDir = path.join(dir, "async");
		fs.mkdirSync(asyncDir, { recursive: true });
		const command = writeFakeZcode(path.join(dir, "bin"), `
			const big = '{"eventId":"22222222-2222-4222-8222-222222222222","payload":{"toolCallId":"call_big","toolName":"Read","kind":"result","result":"' + "y".repeat(300 * 1024) + '"},"sessionId":"sess_root","type":"tool.updated"}';
			process.stdout.write(big + "\\n");
			process.stdout.write(JSON.stringify({ type: "session.updated", sessionId: "sess_root", payload: {} }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "result", response: "done", usage: {} }) + "\\n");
		`);
		const launch = resolveZCodeLaunch({
			inheritProjectContext: false,
			adapter: "zcode",
			command,
			cwd: dir,
			prompt: "<System instructions>\nTest.\n\n<Task>\nDo the thing.",
			asyncDir,
			stepIndex: 0,
			userAgentsDir: path.join(dir, "user-agents"),
			callbacks: { onChildEvent: (event) => childEvents.push(event) },
			env: process.env,
		});
		const ran = await runExternalCli(omitUndefined({
			command: launch.command,
			args: launch.args,
			cwd: dir,
			prompt: launch.prompt,
			asyncDir,
			stepIndex: 0,
			environment: launch.environment,
			preflight: launch.preflight,
			parser: launch.parser,
			promptFilePath: launch.promptFilePath,
			temporaryDirectories: launch.temporaryDirectories,
			temporaryFiles: launch.temporaryFiles,
		}));
		assert.equal(ran.exitCode, 0, ran.error ?? "run failed");
		assert.equal(ran.output, "done", "the report still arrives after the oversized line");
		const ended = childEvents.find((event) => event.type === "tool_execution_end" && event.toolCallId === "call_big");
		assert.ok(ended, "the oversized tool is closed so nothing stays in flight");
		const result = childEvents.find((event) => event.type === "message_end" && (event.message as { toolCallId?: string } | undefined)?.toolCallId === "call_big");
		assert.equal((result?.message as { isError?: boolean } | undefined)?.isError, true);
		assert.match(((result?.message as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text) ?? "", /oversized line skipped \(\d+ bytes\)/);
	});

	it("keeps a >32 MiB ephemeral delta flood inside the wire budget without logging it", async () => {
		const dir = tempDir();
		const command = writeFakeZcode(path.join(dir, "bin"), `
			const delta = '{"eventId":"11111111-1111-4111-8111-111111111111","payload":{"assistantMessageId":"msg_flood","kind":"reasoning_delta","delta":"' + "x".repeat(4096) + '"},"seq":1,"sessionId":"sess_root","timestamp":0,"traceId":"t","turnId":"u","type":"model.streaming"}';
			for (let i = 0; i < 9000; i++) process.stdout.write(delta + "\\n");
			process.stdout.write(JSON.stringify({ type: "result", response: "done", usage: {} }) + "\\n");
		`);
		const ran = await runLaunch(dir, command, {});
		assert.equal(ran.exitCode, 0, ran.error ?? "run failed");
		assert.equal(ran.output, "done");
		const stdoutLog = fs.readFileSync(ran.externalProcess.stdoutPath, "utf-8");
		assert.equal(stdoutLog.includes("model.streaming"), false, "ephemeral delta lines must not land in the stdout log");
		assert.ok(Buffer.byteLength(stdoutLog) < 1024 * 1024, "the stdout log stays far below its cap");
	});

	it("hands the resumed session id to the parser it builds", async () => {
		const dir = tempDir();
		const command = writeFakeZcode(path.join(dir, "bin"), `
			process.stdout.write(JSON.stringify({ type: "session.updated", sessionId: ${JSON.stringify(CHILD_SESSION)}, payload: {} }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "turn.completed", sessionId: ${JSON.stringify(CHILD_SESSION)}, payload: { response: "Reviewed again: still correct.", resultType: "success", usage: { inputTokens: 100, outputTokens: 10 } } }) + "\\n");
			process.exit(0);
		`);
		const ran = await runLaunch(dir, command, { resumeSessionId: CHILD_SESSION });
		assert.equal(ran.exitCode, 0, ran.error ?? "run failed");
		assert.equal(ran.parserTerminal?.state, "completed", `parser must settle the resumed run, got: ${JSON.stringify(ran.parserTerminal)}`);
		assert.equal(ran.output, "Reviewed again: still correct.");
		assert.equal(ran.externalProcess.externalSessionId, CHILD_SESSION);
	});
});

describe("ZCode adapter registration and contract", () => {
	it("never resolves a prototype key through the tool map (P2-1)", () => {
		assert.equal(typeof mapPiToolToZCode("constructor"), "string", "prototype keys fall through to the passthrough, not a function");
		assert.equal(mapPiToolToZCode("__proto__"), "__proto__", "unknown names pass through as plain strings, never as inherited objects");
	});
	it("registers both adapters as code-owned with a prompt-file runner status", () => {
		assert.ok((CODE_OWNED_EXTERNAL_CLI_ADAPTER_IDS as readonly string[]).includes("zcode"));
		assert.ok((CODE_OWNED_EXTERNAL_CLI_ADAPTER_IDS as readonly string[]).includes("zcode-writer"));
		assert.equal(isCodeOwnedExternalCliAdapterId("zcode"), true);

		for (const adapter of ["zcode", "zcode-writer"] as const) {
			const status = resolveExternalCliRunnerStatus({ adapter, command: "zcode" });
			assert.equal(status.adapter.executionMode, "one-shot-prompt-file");
			assert.equal(status.adapter.id, adapter);
			assert.equal(status.capabilities.resume, true, "slice 3: real-machine resume evidence flips the flag");
			assert.equal(status.nonResumableReason, undefined, "a resumable adapter records no nonResumableReason");
			assert.ok(status.safety, "code-owned adapters declare their safety profile");
			assert.equal(status.safety?.sessionReuse, true, "ZCode reuses its persisted session across follow-ups");
			assert.equal(status.safety?.access, adapter === "zcode" ? "read-only" : "workspace-write");
		}
	});

	it("refuses Herdr machine placement for the ZCode adapters", () => {
		assert.match(formatHerdrMachineRunnerUnsupported({ machine: "gpu-box", agentName: "zc", runnerType: "external-cli", adapter: "zcode" }) ?? "", /machine|adapter/i);
		assert.match(formatHerdrMachineRunnerUnsupported({ machine: "gpu-box", agentName: "zc", runnerType: "external-cli", adapter: "zcode-writer" }) ?? "", /machine|adapter/i);
		assert.equal(formatHerdrMachineRunnerUnsupported({ machine: "gpu-box", agentName: "zc", runnerType: "external-cli", adapter: "cursor-agent" }), undefined);
	});

	it("reserves the zcode selection name for the read-only adapter", () => {
		assert.match(
			validateCodeOwnedProfileRunner({ name: "zcode", runner: { type: "external-cli", adapter: "zcode-writer" } }) ?? "",
			/reserved for the read-only/,
		);
		assert.equal(validateCodeOwnedProfileRunner({ name: "zcode", runner: { type: "external-cli", adapter: "zcode" } }), undefined);
	});

	it("accepts runner.contextWindow and runner.strategy on ZCode runners and rejects them elsewhere (slice 4)", () => {
		const dir = tempDir();
		const agentsDir = path.join(dir, ".pi", "agents");
		fs.mkdirSync(agentsDir, { recursive: true });
		const runner = (extra: string): string => `---\nname: placeholder\ndescription: placeholder\nrunner:\n  type: external-cli\n  command: zcode\n${extra}---\nReview.\n`;
		fs.writeFileSync(path.join(agentsDir, "zc-tuned.md"), runner("  adapter: zcode\n  contextWindow: 100000\n  strategy: direct\n").replace("name: placeholder", "name: zc-tuned"), "utf-8");
		fs.writeFileSync(path.join(agentsDir, "zc-low-window.md"), runner("  adapter: zcode\n  contextWindow: 15000\n").replace("name: placeholder", "name: zc-low-window"), "utf-8");
		fs.writeFileSync(path.join(agentsDir, "zc-frac-window.md"), runner("  adapter: zcode\n  contextWindow: 100.5\n").replace("name: placeholder", "name: zc-frac-window"), "utf-8");
		fs.writeFileSync(path.join(agentsDir, "zc-bad-strategy.md"), runner("  adapter: zcode\n  strategy: subagent\n").replace("name: placeholder", "name: zc-bad-strategy"), "utf-8");
		fs.writeFileSync(path.join(agentsDir, "codex-window.md"), runner("  adapter: codex-exec\n  contextWindow: 100000\n").replace("name: placeholder", "name: codex-window"), "utf-8");
		fs.writeFileSync(path.join(agentsDir, "claude-strategy.md"), runner("  adapter: claude-code\n  strategy: direct\n").replace("name: placeholder", "name: claude-strategy"), "utf-8");
		fs.writeFileSync(path.join(agentsDir, "pi-strategy.md"), "---\nname: pi-strategy\ndescription: placeholder\nrunner:\n  type: pi\n  strategy: direct\n---\nReview.\n", "utf-8");
		const discovered = discoverAgentsAll(dir);
		const tuned = discovered.project.find((candidate) => candidate.name === "zc-tuned");
		const tunedRunner = tuned?.runner?.type === "external-cli" ? tuned.runner : undefined;
		assert.equal(tunedRunner?.contextWindow, 100000);
		assert.equal(tunedRunner?.strategy, "direct");
		const expectedError: Record<string, RegExp> = {
			"zc-low-window": /contextWindow must be an integer/,
			"zc-frac-window": /contextWindow must be an integer/,
			"zc-bad-strategy": /strategy must be 'driver' or 'direct'/,
			"codex-window": /unsupported fields: contextWindow/,
			"claude-strategy": /unsupported fields: strategy/,
			"pi-strategy": /only 'type' is supported/,
		};
		for (const [bad, pattern] of Object.entries(expectedError)) {
			assert.equal(discovered.project.some((candidate) => candidate.name === bad), false, `${bad} must fail to load`);
			assert.match(discovered.agentDiagnostics?.find((diagnostic) => diagnostic.name === bad)?.error ?? "", pattern);
		}
	});

	it("lists both adapters among the builtin agent names", () => {
		assert.ok((BUILTIN_AGENT_NAMES as readonly string[]).includes("zcode"));
		assert.ok((BUILTIN_AGENT_NAMES as readonly string[]).includes("zcode-writer"));
	});

	it("accepts model, thinking, tools whitelist and only-narrowing excludeTools frontmatter on the ZCode adapters", () => {
		const dir = tempDir();
		const agentsDir = path.join(dir, ".pi", "agents");
		fs.mkdirSync(agentsDir, { recursive: true });
		fs.writeFileSync(path.join(agentsDir, "zc-pinned.md"), `---\nname: zc-pinned\ndescription: Pinned ZCode\nmodel: zai/GLM-5.4\nthinking: low\ntools: [Read, Grep, contact_supervisor]\nexcludeTools: [Edit]\nrunner:\n  type: external-cli\n  adapter: zcode\n  command: zcode\n---\nReview.\n`, "utf-8");
		fs.writeFileSync(path.join(agentsDir, "zc-bad-tool.md"), `---\nname: zc-bad-tool\ndescription: Bad exclusion\nexcludeTools: [Agent]\nrunner:\n  type: external-cli\n  adapter: zcode\n  command: zcode\n---\nReview.\n`, "utf-8");
		fs.writeFileSync(path.join(agentsDir, "zc-bad-model.md"), `---\nname: zc-bad-model\ndescription: Bad model field\nmodel: gpt-5\nrunner:\n  type: external-cli\n  adapter: codex-exec\n  command: codex\n---\nReview.\n`, "utf-8");
		const discovered = discoverAgentsAll(dir);
		const pinned = discovered.project.find((candidate) => candidate.name === "zc-pinned");
		assert.equal(pinned?.model, "zai/GLM-5.4");
		assert.equal(pinned?.thinking, "low");
		assert.deepEqual(pinned?.tools, ["Read", "Grep", "contact_supervisor"], "the Pi tools whitelist loads for a ZCode runner (P1-2)");
		assert.deepEqual(pinned?.excludeTools, ["Edit"]);
		assert.equal(discovered.project.some((candidate) => candidate.name === "zc-bad-tool"), false);
		assert.match(discovered.agentDiagnostics?.find((diagnostic) => diagnostic.name === "zc-bad-tool")?.error ?? "", /cannot remove 'Agent'/);
		assert.equal(discovered.project.some((candidate) => candidate.name === "zc-bad-model"), false);
		assert.match(discovered.agentDiagnostics?.find((diagnostic) => diagnostic.name === "zc-bad-model")?.error ?? "", /declares unsupported Pi-only fields: model/);
	});
});

type BuiltSteps = ReturnType<typeof buildAsyncRunnerSteps>;

function zcAgent(name: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		name,
		description: `${name} agent`,
		systemPrompt: "You are a test agent.",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritGlobalContext: false,
		inheritSkills: false,
		source: "project",
		filePath: `${name}.md`,
		runner: { type: "external-cli", adapter: "zcode", command: "zcode" },
		...overrides,
	} as AgentConfig;
}

const buildCtx = {
	cwd: process.cwd(),
	currentSessionId: "session-1",
	currentModel: undefined,
	currentModelProvider: undefined,
	modelScope: undefined,
};

type BuildParams = Parameters<typeof buildAsyncRunnerSteps>[1];

function build(chain: BuildParams["chain"], agents: AgentConfig[], overrides: Partial<BuildParams> = {}) {
	return buildAsyncRunnerSteps("zc-dispatch", {
		chain,
		agents,
		ctx: buildCtx as BuildParams["ctx"],
		asyncDir: path.join(process.cwd(), ".tmp-zc-dispatch"),
		maxSubagentDepth: 2,
		...overrides,
	});
}

function firstZcodeOverride(built: BuiltSteps): ZCodeOverride | undefined {
	if (!("steps" in built)) return undefined;
	return (built.steps[0] as { zcodeOverride?: ZCodeOverride } | undefined)?.zcodeOverride;
}

describe("ZCode dispatch through the step builder", () => {
	it("carries a chain-step model suffix into the override", () => {
		const built = build([{ agent: "zc", task: "Review", model: "zai/GLM-5.4:high" }], [zcAgent("zc")]);
		const override = firstZcodeOverride(built);
		assert.deepEqual(override?.selection, { providerId: "zai", modelId: "GLM-5.4", reasoningLevel: "high" });
		assert.equal(override?.model, "zai/GLM-5.4");
	});

	it("carries an agent-pinned model even without a level", () => {
		const built = build([{ agent: "zc", task: "Review" }], [zcAgent("zc", { model: "zai/GLM-5.4" })]);
		assert.deepEqual(firstZcodeOverride(built)?.selection, { providerId: "zai", modelId: "GLM-5.4" });
	});

	it("takes a bare level on the agent's own model", () => {
		const built = build([{ agent: "zc", task: "Review", model: ":low" }], [zcAgent("zc", { model: "zai/GLM-5.4" })]);
		assert.deepEqual(firstZcodeOverride(built)?.selection, { providerId: "zai", modelId: "GLM-5.4", reasoningLevel: "low" });
	});

	it("compares the requested Pi level against maxThinking (P2-6 ruling)", () => {
		const built = build([{ agent: "zc", task: "Review", model: ":medium" }], [zcAgent("zc", { model: "zai/GLM-5.4", maxThinking: "low" })]);
		assert.ok(!("steps" in built));
		if (!("error" in built)) return;
		assert.match(built.error, /Thinking level 'medium' exceeds configured maximum 'low'/);
	});

	it("narrows excludeTools into the override without selecting a model", () => {
		const built = build([{ agent: "zc", task: "Review" }], [zcAgent("zc", { excludeTools: ["Edit", "Bash"] })]);
		const override = firstZcodeOverride(built);
		assert.deepEqual(override?.excludeTools, ["Edit", "Bash"]);
		assert.equal(override?.selection, undefined);
	});

	it("accepts a tool budget at dispatch and hands it to the launch resolution", () => {
		const built = build([{ agent: "zc", task: "Review" }], [zcAgent("zc", { toolBudget: { hard: 5 } })]);
		assert.ok("steps" in built, "error" in built ? built.error : "build failed");
		const step = built.steps[0] as { toolBudget?: { hard: number } } | undefined;
		assert.equal(step?.toolBudget?.hard, 5);
	});

	it("fails closed on an enforced model scope for a chain step", () => {
		const scoped = { ...buildCtx, modelScope: { enforce: true, allow: ["anthropic/claude-opus-4-5"] } };
		const outside = buildAsyncRunnerSteps("zc-scope-out", {
			chain: [{ agent: "zc", task: "Review", model: "zai/GLM-5.4:high" }],
			agents: [zcAgent("zc")],
			ctx: scoped as BuildParams["ctx"],
			asyncDir: path.join(process.cwd(), ".tmp-zc-dispatch"),
			maxSubagentDepth: 2,
		});
		assert.ok(!("steps" in outside), "an out-of-scope chain step must fail the build");
		if (!("error" in outside)) return;
		assert.match(outside.error, /outside the configured subagent model scope/);

		const unnamed = buildAsyncRunnerSteps("zc-scope-none", {
			chain: [{ agent: "zc", task: "Review" }],
			agents: [zcAgent("zc")],
			ctx: scoped as BuildParams["ctx"],
			asyncDir: path.join(process.cwd(), ".tmp-zc-dispatch"),
			maxSubagentDepth: 2,
		});
		assert.ok(!("steps" in unnamed), "an unnamed model must fail the build under an enforced scope");
		if (!("error" in unnamed)) return;
		assert.match(unnamed.error, /cannot be checked against an enforced subagent model scope/);
	});

	it("resolves a ZCode override the way the launch consumes it", () => {
		const override = resolveZCodeOverride({ agent: { name: "zc", model: "zai/GLM-5.4" } })!;
		assert.deepEqual(override.selection, { providerId: "zai", modelId: "GLM-5.4" });
	});
});

describe("ZCode single-launch dispatch", () => {
	installAsyncExecutionHooks();
	const asyncOnly = {};

	it("carries a model override through a real launch, records progress, and cleans its temporaries", asyncOnly, async () => {
		const dir = tempDir("zc-e2e-");
		const evidence = path.join(dir, "argv.jsonl");
		const fixturePath = fileURLToPath(new URL("../../test/fixtures/zcode/driver-smoke.jsonl", import.meta.url));
		const command = writeFakeZcode(path.join(dir, "bin"), `
			const fsMod = require("node:fs");
			const pathMod = require("node:path");
			const configPath = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
			const argv = process.argv.slice(1);
			const promptArg = argv[argv.indexOf("--prompt") + 1] ?? "";
			const workerMatch = promptArg.match(/subagent_type: "(pislim-[^"]+)"/);
			const profilePath = workerMatch ? pathMod.join(process.env.HOME, ".zcode", "agents", workerMatch[1] + ".md") : null;
			fsMod.appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({
				argv,
				providerConfig: configPath ? fsMod.readFileSync(configPath, "utf-8") : null,
				workerProfile: profilePath && fsMod.existsSync(profilePath) ? fsMod.readFileSync(profilePath, "utf-8") : null,
			}) + "\\n");
			for (const line of fsMod.readFileSync(${JSON.stringify(fixturePath)}, "utf-8").split("\\n")) {
				if (line.trim()) process.stdout.write(line + "\\n");
			}
			process.exit(0);
		`);
		const zcodeAgentsDir = path.join(os.homedir(), ".zcode", "agents");
		const listWorkers = (): string[] => { try { return fs.readdirSync(zcodeAgentsDir).filter((name) => /^pislim-.*\.md$/.test(name)); } catch { return []; } };
		const workersBefore = listWorkers();
		const id = `zc-dispatch-single-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Review the handoff",
			modelOverride: "zai/GLM-5.4:high",
			agentConfig: makeAgent("zc", { runner: { type: "external-cli", adapter: "zcode", command } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-e2e-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		const resultPath = await waitForAsyncResultFile(id, 15_000);
		const result = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { success?: boolean; results?: Array<{ output?: string; error?: string; artifactPaths?: { metadataPath?: string; transcriptPath?: string } }> };

		const records = fs.existsSync(evidence)
			? fs.readFileSync(evidence, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv?: string[]; providerConfig?: string | null; workerProfile?: string | null })
			: [];
		const launch = records.find((record) => record.argv?.includes("--mode"));
		assert.ok(launch, "fake zcode recorded no real launch");
		assert.ok(launch.argv?.includes("--no-color"));
		assert.match(launch.workerProfile ?? "", /^injectAgentsMd: false$/m, "an agent without inherited project context keeps injectAgentsMd off in the worker profile");
		const disallowed = launch.argv?.[launch.argv.indexOf("--disallowed-tools") + 1] ?? "";
		assert.ok(disallowed.includes("Bash"), `read-only adapter must still disallow Bash, got ${JSON.stringify(disallowed)}`);
		const config = JSON.parse(launch.providerConfig ?? "{}") as { config?: { defaultModelSelection?: Record<string, unknown> } };
		assert.deepEqual(config.config?.defaultModelSelection, {
			providerId: "zai",
			modelId: "GLM-5.4",
			options: { reasoningLevel: "high" },
		});

		assert.ok((result.results?.[0]?.output ?? "").trim().length > 0, `reply must be non-empty, got: ${result.results?.[0]?.error ?? ""}`);

		// status.json carries the parser progress the whole way (brief §3.2).
		const status = readStatus(path.join(ASYNC_DIR, id)) as { steps?: Array<{ externalProcess?: { externalSessionId?: string }; tokens?: { total?: number }; toolCount?: number; progressText?: string; transcriptPath?: string; turnCount?: number }> };
		const step = status.steps?.[0];
		assert.match(step?.externalProcess?.externalSessionId ?? "", /^sess_/, `externalSessionId missing, step: ${JSON.stringify({ toolCount: step?.toolCount, progressText: step?.progressText })}`);
		assert.equal(step?.tokens?.total, 33820, "root and child usage must merge without double-counting");
		assert.equal(step?.turnCount, 2, "turns must count model requests (per-request message_end), step: " + JSON.stringify({ turnCount: step?.turnCount, toolCount: step?.toolCount, progressText: step?.progressText }));
		assert.equal((step?.toolCount ?? 0) >= 1, true, `toolCount missing, step: ${JSON.stringify({ toolCount: step?.toolCount, progressText: step?.progressText })}`);
		assert.ok((step?.progressText ?? "").length > 0, "progressText must survive to status.json");

		// The transcript holds the structured tool and message events (brief §3.2).
		const transcriptPath = step?.transcriptPath ?? result.results?.[0]?.artifactPaths?.transcriptPath;
		assert.ok(transcriptPath, "a zcode step must record its transcript path");
		const transcript = fs.readFileSync(transcriptPath!, "utf-8");
		assert.ok(transcript.includes("tool_execution_start"), "transcript misses tool_execution_start");
		assert.ok(transcript.includes("tool_execution_end"), "transcript misses tool_execution_end");
		assert.ok(transcript.includes('"role":"toolResult"'), "transcript misses a toolResult message");
		assert.ok(transcript.includes('"role":"assistant"'), "transcript misses an assistant message");

		// metadata.json carries the ZCode usage buckets (brief §2.2 #11).
		const metadataPath = result.results?.[0]?.artifactPaths?.metadataPath;
		assert.ok(metadataPath, "metadata artifact path missing");
		const metadata = JSON.parse(fs.readFileSync(metadataPath!, "utf-8")) as { zcodeUsage?: { total?: { totalTokens?: number } } };
		assert.equal(metadata.zcodeUsage?.total?.totalTokens, 33820, "metadata.json must carry the zcodeUsage buckets");

		// P1-1: the temporary driver profile and provider-config directory are gone.
		let workersLeft = listWorkers().filter((name) => !workersBefore.includes(name));
		for (let waited = 0; waited < 10_000 && workersLeft.length > 0; waited += 500) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			workersLeft = listWorkers().filter((name) => !workersBefore.includes(name));
		}
		assert.deepEqual(workersLeft, [], "temporary pislim worker profile was not removed");
		const runDir = path.join(ASYNC_DIR, id);
		const leftoverTmp = fs.existsSync(runDir) ? fs.readdirSync(runDir).filter((name) => name.endsWith(".zcode-tmp")) : [];
		assert.deepEqual(leftoverTmp, [], "temporary provider-config directory was not removed");
	});

	it("carries inheritProjectContext: true into the worker profile's injectAgentsMd", asyncOnly, async () => {
		const dir = tempDir("zc-e2e-inherit-");
		const evidence = path.join(dir, "argv.jsonl");
		const command = writeFakeZcode(path.join(dir, "bin"), `
			const fsMod = require("node:fs");
			const pathMod = require("node:path");
			const argv = process.argv.slice(1);
			const promptArg = argv[argv.indexOf("--prompt") + 1] ?? "";
			const workerMatch = promptArg.match(/subagent_type: "(pislim-[^"]+)"/);
			const profilePath = workerMatch ? pathMod.join(process.env.HOME, ".zcode", "agents", workerMatch[1] + ".md") : null;
			fsMod.appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({
				argv,
				workerProfile: profilePath && fsMod.existsSync(profilePath) ? fsMod.readFileSync(profilePath, "utf-8") : null,
			}) + "\\n");
			process.stdout.write(JSON.stringify({ type: "result", response: "done", usage: {} }) + "\\n");
			process.exit(0);
		`);
		const id = `zc-dispatch-inherit-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Review the handoff",
			agentConfig: makeAgent("zc", { inheritProjectContext: true, runner: { type: "external-cli", adapter: "zcode", command } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-e2e-inherit-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		await waitForAsyncResultFile(id, 15_000);

		const records = fs.existsSync(evidence)
			? fs.readFileSync(evidence, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv?: string[]; workerProfile?: string | null })
			: [];
		const launch = records.find((record) => record.argv?.includes("--mode"));
		assert.ok(launch, "fake zcode recorded no real launch");
		assert.match(launch.workerProfile ?? "", /^injectAgentsMd: true$/m, "the worker profile must ask ZCode to inject the working directory's repository instructions");
	});

	it("dispatches runner.strategy: direct without launcher argv or worker profile artifacts", asyncOnly, async () => {
		const dir = tempDir("zc-e2e-direct-");
		const evidence = path.join(dir, "argv.jsonl");
		const command = writeFakeZcode(path.join(dir, "bin"), `
			require("node:fs").appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({ argv: process.argv.slice(1) }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "result", response: "done", usage: {} }) + "\\n");
			process.exit(0);
		`);
		const zcodeAgentsDir = path.join(os.homedir(), ".zcode", "agents");
		const listWorkers = (): string[] => { try { return fs.readdirSync(zcodeAgentsDir).filter((name) => /^pislim-.*\.md$/.test(name)); } catch { return []; } };
		const workersBefore = listWorkers();
		const id = `zc-dispatch-direct-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Review the handoff",
			agentConfig: makeAgent("zc", { runner: { type: "external-cli", adapter: "zcode", command, strategy: "direct" } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-e2e-direct-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		const resultPath = await waitForAsyncResultFile(id, 15_000);
		const result = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { success?: boolean; results?: Array<{ output?: string; error?: string }> };
		assert.equal(result.results?.[0]?.output, "done", `direct run must settle normally, got: ${result.results?.[0]?.error ?? ""}`);

		const records = fs.existsSync(evidence)
			? fs.readFileSync(evidence, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv?: string[] })
			: [];
		const launch = records.find((record) => record.argv?.includes("--mode"));
		assert.ok(launch, "fake zcode recorded no real launch");
		const argvText = (launch.argv ?? []).join(" ");
		assert.ok(!argvText.includes("--agent-always-background"), `direct argv must not launch a driver, got: ${argvText}`);
		assert.ok(!argvText.includes("--attach"), "the short direct prompt travels inline");
		assert.ok(argvText.includes("Review the handoff"), "direct mode delivers the task itself, not a launcher prompt");
		const workersLeft = listWorkers().filter((name) => !workersBefore.includes(name));
		assert.deepEqual(workersLeft, [], "direct mode must not write a pislim worker profile");
	});

	it("keeps the parser-observed thinking level on the settled step", async () => {
		const dir = tempDir("zc-e2e-thinking-");
		const fixturePath = fileURLToPath(new URL("../../test/fixtures/zcode/driver-smoke.jsonl", import.meta.url));
		const command = writeFakeZcode(path.join(dir, "bin"), `
			const fsMod = require("node:fs");
			for (const line of fsMod.readFileSync(${JSON.stringify(fixturePath)}, "utf-8").split("\\n")) {
				if (line.trim()) process.stdout.write(line + "\\n");
			}
			process.exit(0);
		`);
		const id = `zc-dispatch-thinking-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Review the handoff",
			agentConfig: makeAgent("zc", { runner: { type: "external-cli", adapter: "zcode", command } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-e2e-thinking-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		await waitForAsyncResultFile(id, 15_000);

		const status = readStatus(path.join(ASYNC_DIR, id)) as { steps?: Array<{ status?: string; model?: string; thinking?: string }> };
		const step = status.steps?.[0];
		assert.equal(step?.status, "complete");
		assert.equal(step?.thinking, "high", `settled step must keep the parser-observed thinking level, got: ${JSON.stringify({ thinking: step?.thinking, model: step?.model })}`);
		assert.match(step?.model ?? "", /GLM-5\.3-Flash/, "settled step keeps the usage-observed model");
	});

	it("reports the ZCode reasoning level at launch, before the parser observes one", asyncOnly, async () => {
		const dir = tempDir("zc-e2e-launch-thinking-");
		// No model or thinking events: whatever status.json says during the run came from launch alone.
		const command = writeFakeZcode(path.join(dir, "bin"), `
			setTimeout(() => {
				process.stdout.write(JSON.stringify({ type: "result", response: "done", usage: {} }) + "\\n");
				process.exit(0);
			}, 3000);
		`);
		const id = `zc-dispatch-launch-thinking-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Review the handoff",
			agentConfig: makeAgent("zc", { model: "account:bigmodel-individual-coding-plan/GLM-5.3-Flash", thinking: "medium", runner: { type: "external-cli", adapter: "zcode", command } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-e2e-launch-thinking-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");

		let duringRun: string | undefined;
		await waitForStepState(id, "running", 15_000);
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline) {
			const status = readStatus(path.join(ASYNC_DIR, id)) as { steps?: Array<{ status?: string; thinking?: string }> } | null;
			if (status?.steps?.[0]?.thinking !== undefined) {
				duringRun = status.steps[0].thinking;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		await waitForAsyncResultFile(id, 15_000);
		assert.equal(duringRun, "low", `ZCode collapses medium onto low at launch; the panel must not show a level the worker cannot run, got: ${JSON.stringify(duringRun)}`);
		const settled = readStatus(path.join(ASYNC_DIR, id)) as { steps?: Array<{ status?: string; thinking?: string }> };
		assert.equal(settled.steps?.[0]?.status, "complete");
		assert.equal(settled.steps?.[0]?.thinking, "low", "settlement keeps the launch-reported level when no parser event refines it");
	});

	it("clears the long-running activity state when the external process settles", async () => {
		const dir = tempDir("zc-e2e-activity-");
		const fixturePath = fileURLToPath(new URL("../../test/fixtures/zcode/driver-smoke.jsonl", import.meta.url));
		const command = writeFakeZcode(path.join(dir, "bin"), `
			const fsMod = require("node:fs");
			for (const line of fsMod.readFileSync(${JSON.stringify(fixturePath)}, "utf-8").split("\\n")) {
				if (line.trim()) process.stdout.write(line + "\\n");
			}
			// Stay alive past the 1s activity timer so the long-running notice fires mid-run.
			setTimeout(() => process.exit(0), 3000);
		`);
		const id = `zc-dispatch-activity-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Review the handoff",
			agentConfig: makeAgent("zc", { runner: { type: "external-cli", adapter: "zcode", command } } as never),
			controlConfig: { ...DEFAULT_CONTROL_CONFIG, activeNoticeAfterTokens: 1 },
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-e2e-activity-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		// Prove the mark actually appears mid-run, otherwise "cleared after" below proves nothing.
		let markedMidRun = false;
		await waitForStepState(id, "running", 15_000);
		const markDeadline = Date.now() + 2500;
		while (Date.now() < markDeadline) {
			const midRun = readStatus(path.join(ASYNC_DIR, id)) as { steps?: Array<{ status?: string; activityState?: string }> } | null;
			if (midRun?.steps?.[0]?.activityState === "active_long_running") {
				markedMidRun = true;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.ok(markedMidRun, "the long-running mark must appear while the fake CLI is still running");
		await waitForAsyncResultFile(id, 20_000);

		const status = readStatus(path.join(ASYNC_DIR, id)) as { steps?: Array<{ status?: string; error?: string; activityState?: string }>; activityState?: string };
		const step = status.steps?.[0];
		assert.equal(step?.status, "complete", `activity run failed: ${JSON.stringify({ error: step?.error, state: status.steps?.[0]?.activityState })}`);
		assert.ok(!("activityState" in step), `settled step must not keep activityState, got: ${JSON.stringify(status.steps?.[0])}`);
		assert.equal(status.activityState, undefined, "run-level activity state must not linger after the last external step settles");
	});
});

describe("ZCode follow-up dispatch", () => {
	installAsyncExecutionHooks();

	/** Fake zcode body: records its argv + prompt, then replays a resumed session. */
	function resumeBody(evidence: string): string {
		return `
			const fsMod = require("node:fs");
			const argv = process.argv.slice(1);
			fsMod.appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({ argv, prompt: argv[argv.indexOf("--prompt") + 1] ?? null }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "session.updated", sessionId: ${JSON.stringify(CHILD_SESSION)}, payload: {} }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "turn.completed", sessionId: ${JSON.stringify(CHILD_SESSION)}, payload: { response: "Resumed answer.", resultType: "success", usage: { inputTokens: 10, outputTokens: 5 } } }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "result", sessionId: ${JSON.stringify(CHILD_SESSION)}, response: "Resumed answer.", resultType: "success", usage: { inputTokens: 10, outputTokens: 5 } }) + "\\n");
			process.exit(0);
		`;
	}

	async function readEvidence(evidence: string): Promise<Array<{ argv: string[]; prompt: string | null }>> {
		return fs.existsSync(evidence)
			? fs.readFileSync(evidence, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; prompt: string | null })
			: [];
	}

	it("carries a zcodeFollowUp param onto the launched step and omits it otherwise", async () => {
		const dir = tempDir("zc-follow-step-");
		const evidence = path.join(dir, "argv.jsonl");
		const command = writeFakeZcode(path.join(dir, "bin"), resumeBody(evidence));
		const followUp = { sourceRunId: "zc-follow-source", sourceStepIndex: 0, sessionId: CHILD_SESSION };
		const id = `zc-follow-step-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Was the follow-up question answered?",
			zcodeFollowUp: followUp,
			agentConfig: makeAgent("zc", { systemPrompt: "You are a test agent.", runner: { type: "external-cli", adapter: "zcode", command, strategy: "direct" } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-follow-step-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		await waitForAsyncResultFile(id, 15_000);

		const plainId = `zc-follow-plain-${Date.now().toString(36)}`;
		const plain = executeAsyncSingle(plainId, {
			agent: "zc",
			task: "Review the handoff",
			agentConfig: makeAgent("zc", { systemPrompt: "You are a test agent.", runner: { type: "external-cli", adapter: "zcode", command, strategy: "direct" } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-follow-plain-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(plain.isError, undefined, plain.content[0]?.text ?? "launch failed");
		await waitForAsyncResultFile(plainId, 15_000);

		// The step's follow-up fields have no durable copy: the runner child deletes
		// its config file right after reading it. Their observable trail is the
		// launched argv -- `--resume` is produced solely from step.zcodeFollowUp.sessionId.
		const records = await readEvidence(evidence);
		assert.equal(records.length, 2, `expected exactly two fake-zcode launches, got ${JSON.stringify(records)}`);
		const resumed = records[0]!.argv.includes("--resume") ? records[0] : records[1];
		const plainLaunch = resumed === records[0] ? records[1] : records[0];
		assert.ok(resumed!.argv.includes("--resume"), `the follow-up launch must pass --resume, got: ${JSON.stringify(resumed!.argv)}`);
		assert.equal(resumed!.argv[resumed!.argv.indexOf("--resume") + 1], CHILD_SESSION);
		assert.ok(plainLaunch && !plainLaunch.argv.includes("--resume"), `a plain launch must carry no follow-up fields, got: ${JSON.stringify(plainLaunch.argv)}`);
	});

	it("passes --resume with the session id and the follow-up prompt when the step carries zcodeFollowUp", async () => {
		const dir = tempDir("zc-follow-launch-");
		const evidence = path.join(dir, "argv.jsonl");
		const command = writeFakeZcode(path.join(dir, "bin"), resumeBody(evidence));
		const followUp = { sourceRunId: "zc-follow-source", sourceStepIndex: 0, sessionId: CHILD_SESSION };
		const id = `zc-follow-launch-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Was the handoff review correct? Check the follow-up.",
			zcodeFollowUp: followUp,
			agentConfig: makeAgent("zc", { systemPrompt: "You are a test agent.", runner: { type: "external-cli", adapter: "zcode", command, strategy: "direct" } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-follow-launch-cwd-"), currentSessionId: "session-1" },
			artifactsDir: path.join(dir, "artifacts"),
			artifactConfig: { enabled: true, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		await waitForAsyncResultFile(id, 15_000);

		const records = await readEvidence(evidence);
		const launch = records.find((record) => record.argv.includes("--mode"));
		assert.ok(launch, `fake zcode recorded no real launch: ${JSON.stringify(records)}`);
		assert.ok(launch.argv.includes("--resume"), `resumed launch must pass --resume, got: ${JSON.stringify(launch.argv)}`);
		assert.equal(launch.argv[launch.argv.indexOf("--resume") + 1], CHILD_SESSION);
		assert.ok(launch.argv.includes("--prompt"), `resumed launch must pass --prompt, got: ${JSON.stringify(launch.argv)}`);
		assert.ok(!launch.argv.includes("--model"), `a resumed session keeps the model saved inside it, so the launch passes no --model (design D3), got: ${JSON.stringify(launch.argv)}`);
		assert.ok((launch.prompt ?? "").includes("You are a test agent."), "the agent system prompt travels inside the follow-up prompt");
		assert.ok((launch.prompt ?? "").includes("Was the handoff review correct?"), "the follow-up text travels in the prompt");
	});
});
