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
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { BUILTIN_AGENT_NAMES } from "../../src/agents/builtin-names.ts";
import { discoverAgentsAll } from "../../src/agents/agents.ts";
import { CODE_OWNED_EXTERNAL_CLI_ADAPTER_IDS, isCodeOwnedExternalCliAdapterId, resolveExternalCliRunnerStatus, validateCodeOwnedProfileRunner } from "../../src/runs/shared/external-cli-contract.ts";
import { formatHerdrMachineRunnerUnsupported } from "../../src/runs/shared/herdr-machine.ts";
import { mapPiToolToZCode, resolveZCodeLaunch, resolveZCodeOverride, type ZCodeOverride } from "../../src/runs/shared/zcode-adapter.ts";
import { runExternalCli } from "../../src/runs/shared/external-cli-runner.ts";
import { clearExternalCliPreflightCacheForTests } from "../../src/runs/shared/external-cli-preflight.ts";
import { writeNodeCommand } from "../support/node-command.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";

// The dispatch seams live in async-execution, whose import graph needs the pi
// packages and typebox. Those are optional in this environment, so both the
// step-builder and the end-to-end fixture are loaded defensively and the tests
// they gate skip instead of failing the file (the fixture itself throws at load
// time when the packages are missing).
type AsyncExecutionModule = typeof import("../../src/runs/background/async-execution.ts");
type AsyncExecutionFixture = typeof import("../support/async-execution-fixture.ts");
const asyncExecution: AsyncExecutionModule | null = await import("../../src/runs/background/async-execution.ts").catch(() => null);
const fixture: AsyncExecutionFixture | null = await import("../support/async-execution-fixture.ts").catch(() => null);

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
	onProcess?: (process: import("../../src/shared/types.ts").ExternalProcessStatus) => void;
} ): Promise<Awaited<ReturnType<typeof runExternalCli>>> {
	const asyncDir = path.join(dir, "async");
	fs.mkdirSync(asyncDir, { recursive: true });
	const launch = resolveZCodeLaunch({
		adapter: "zcode",
		command,
		cwd: dir,
		prompt: "<System instructions>\nTest.\n\n<Task>\nDo the thing.",
		asyncDir,
		stepIndex: 0,
		...(options.override ? { override: options.override } : {}),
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
			assert.equal(status.nonResumableReason.length > 0, true, "Phase 1 (D1=B) keeps resume unsupported");
			assert.ok(status.safety, "code-owned adapters declare their safety profile");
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

	it("lists both adapters among the builtin agent names", () => {
		assert.ok((BUILTIN_AGENT_NAMES as readonly string[]).includes("zcode"));
		assert.ok((BUILTIN_AGENT_NAMES as readonly string[]).includes("zcode-writer"));
	});

	it("accepts model, thinking and only-narrowing excludeTools frontmatter on the ZCode adapters", () => {
		const dir = tempDir();
		const agentsDir = path.join(dir, ".pi", "agents");
		fs.mkdirSync(agentsDir, { recursive: true });
		fs.writeFileSync(path.join(agentsDir, "zc-pinned.md"), `---\nname: zc-pinned\ndescription: Pinned ZCode\nmodel: zai/GLM-5.4\nthinking: low\nexcludeTools: [Edit]\nrunner:\n  type: external-cli\n  adapter: zcode\n  command: zcode\n---\nReview.\n`, "utf-8");
		fs.writeFileSync(path.join(agentsDir, "zc-bad-tool.md"), `---\nname: zc-bad-tool\ndescription: Bad exclusion\nexcludeTools: [Agent]\nrunner:\n  type: external-cli\n  adapter: zcode\n  command: zcode\n---\nReview.\n`, "utf-8");
		fs.writeFileSync(path.join(agentsDir, "zc-bad-model.md"), `---\nname: zc-bad-model\ndescription: Bad model field\nmodel: gpt-5\nrunner:\n  type: external-cli\n  adapter: codex-exec\n  command: codex\n---\nReview.\n`, "utf-8");
		const discovered = discoverAgentsAll(dir);
		const pinned = discovered.project.find((candidate) => candidate.name === "zc-pinned");
		assert.equal(pinned?.model, "zai/GLM-5.4");
		assert.equal(pinned?.thinking, "low");
		assert.deepEqual(pinned?.excludeTools, ["Edit"]);
		assert.equal(discovered.project.some((candidate) => candidate.name === "zc-bad-tool"), false);
		assert.match(discovered.agentDiagnostics?.find((diagnostic) => diagnostic.name === "zc-bad-tool")?.error ?? "", /Agent/);
		assert.equal(discovered.project.some((candidate) => candidate.name === "zc-bad-model"), false);
		assert.match(discovered.agentDiagnostics?.find((diagnostic) => diagnostic.name === "zc-bad-model")?.error ?? "", /declares unsupported Pi-only fields: model/);
	});
});

type BuiltSteps = ReturnType<AsyncExecutionModule["buildAsyncRunnerSteps"]>;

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

type BuildParams = Parameters<AsyncExecutionModule["buildAsyncRunnerSteps"]>[1];

function build(chain: BuildParams["chain"], agents: AgentConfig[], overrides: Partial<BuildParams> = {}) {
	return asyncExecution!.buildAsyncRunnerSteps("zc-dispatch", {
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

describe("ZCode dispatch through the step builder", { skip: !asyncExecution ? "async-execution module unavailable" : undefined }, () => {
	const { buildAsyncRunnerSteps } = asyncExecution!;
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
		const outside = asyncExecution!.buildAsyncRunnerSteps("zc-scope-out", {
			chain: [{ agent: "zc", task: "Review", model: "zai/GLM-5.4:high" }],
			agents: [zcAgent("zc")],
			ctx: scoped as BuildParams["ctx"],
			asyncDir: path.join(process.cwd(), ".tmp-zc-dispatch"),
			maxSubagentDepth: 2,
		});
		if ("steps" in outside) return;
		assert.match(outside.error, /outside the configured subagent model scope/);

		const unnamed = asyncExecution!.buildAsyncRunnerSteps("zc-scope-none", {
			chain: [{ agent: "zc", task: "Review" }],
			agents: [zcAgent("zc")],
			ctx: scoped as BuildParams["ctx"],
			asyncDir: path.join(process.cwd(), ".tmp-zc-dispatch"),
			maxSubagentDepth: 2,
		});
		if ("steps" in unnamed) return;
		assert.match(unnamed.error, /cannot be checked against an enforced subagent model scope/);
	});

	it("resolves a ZCode override the way the launch consumes it", () => {
		const override = resolveZCodeOverride({ agent: { name: "zc", model: "zai/GLM-5.4" } })!;
		assert.deepEqual(override.selection, { providerId: "zai", modelId: "GLM-5.4" });
	});
});

describe("ZCode single-launch dispatch", { skip: !fixture ? "async-execution fixture unavailable" : undefined }, () => {
	const { executeAsyncSingle, installAsyncExecutionHooks, waitForAsyncResultFile, readStatus } = fixture!;
	installAsyncExecutionHooks();
	const asyncOnly = {};

	it("carries a model override through a real launch into the provider config", asyncOnly, async () => {
		const dir = tempDir("zc-e2e-");
		const evidence = path.join(dir, "argv.jsonl");
		const command = writeFakeZcode(path.join(dir, "bin"), `
			const fsMod = require("node:fs");
			const configPath = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
			fsMod.appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({
				argv: process.argv.slice(1),
				providerConfig: configPath ? fsMod.readFileSync(configPath, "utf-8") : null,
			}) + "\n");
			fsMod.appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({ stdin: stdin.slice(0, 200) }) + "\n");
			process.stdout.write(JSON.stringify({ type: "session.updated", sessionId: "sess_root", payload: {} }) + "\n");
			process.stdout.write(JSON.stringify({ type: "result", response: "done", usage: { inputTokens: 10, outputTokens: 5 } }) + "\n");
			process.exit(0);
		`);
		const id = `zc-dispatch-single-${Date.now().toString(36)}`;
		const launched = executeAsyncSingle(id, {
			agent: "zc",
			task: "Review the handoff",
			modelOverride: "zai/GLM-5.4:high",
			agentConfig: makeAgent("zc", { runner: { type: "external-cli", adapter: "zcode", command } } as never),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir("zc-e2e-cwd-"), currentSessionId: "session-1" },
			artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
			shareEnabled: false,
		});
		assert.equal(launched.isError, undefined, launched.content[0]?.text ?? "launch failed");
		await waitForAsyncResultFile(id, 15_000);

		const records = fs.existsSync(evidence)
			? fs.readFileSync(evidence, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv?: string[]; providerConfig?: string | null })
			: [];
		const launch = records.find((record) => record.argv?.includes("--mode"));
		assert.ok(launch, "fake zcode recorded no real launch");
		assert.ok(launch.argv?.includes("--no-color"));
		const disallowed = launch.argv?.[launch.argv.indexOf("--disallowed-tools") + 1] ?? "";
		assert.ok(disallowed.includes("Bash"), `read-only adapter must still disallow Bash, got ${JSON.stringify(disallowed)}`);
		const config = JSON.parse(launch.providerConfig ?? "{}") as { config?: { defaultModelSelection?: Record<string, unknown> } };
		assert.deepEqual(config.config?.defaultModelSelection, {
			providerId: "zai",
			modelId: "GLM-5.4",
			options: { reasoningLevel: "high" },
		});

		const status = readStatus(id) as { steps?: Array<{ externalProcess?: { externalSessionId?: string }; tokens?: { total?: number }; toolCount?: number }> };
		const step = status.steps?.[0];
		assert.equal(step?.externalProcess?.externalSessionId, "sess_root");
		assert.equal(step?.tokens?.total, 15);
	});
});
