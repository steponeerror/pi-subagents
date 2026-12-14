/**
 * Launch-path unit tests for the native ZCode adapter. The CLI under test is a
 * fake `zcode` script (written per test into a temp dir) so nothing here talks
 * to a real ZCode; the event stream it emits is the trimmed driver fixture.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	assertNotOldZCodeDesktopBinary,
	assertZCodeModelScope,
	createZCodeJsonlParser,
	isZCodeAdapterId,
	looksLikeZCodeDesktopPath,
	resolveZCodeLaunch,
	resolveZCodeOverride,
	toolBudgetUnsupportedError,
	ZCODE_DIRECT_BASE_DISALLOW,
	ZCODE_DRIVER_BASE_DISALLOW,
	ZCODE_READ_ONLY_EXTRA_DISALLOW,
	type ZCodeOverride,
} from "../../src/runs/shared/zcode-adapter.ts";
import { runExternalCli } from "../../src/runs/shared/external-cli-runner.ts";
import { clearExternalCliPreflightCacheForTests } from "../../src/runs/shared/external-cli-preflight.ts";
import { writeNodeCommand } from "../support/node-command.ts";

const tempDirs: string[] = [];
function tempDir(prefix = "zcode-adapter-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}
afterEach(() => {
	clearExternalCliPreflightCacheForTests();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const CHILD_SESSION = "sess_subagent_agent_2048286b-8064-476e-ad00-422a76979b73";
const CHILD_REPORT = "child worker report text";

/**
 * A fake zcode CLI: `--version`/`--help` answer the preflight probes; a real
 * launch replays the trimmed driver fixture (parameterized so tests can break
 * one required help token or the version at a time).
 */
function writeFakeZcode(dir: string, options: { version?: string; helpOmit?: string } = {}): string {
	const version = options.version ?? "4.2.0";
	const helpTokens = ["Usage: zcode [options]", "--prompt", "--cwd", "--mode", "--disallowed-tools", "--agent-always-background", "--attach", "--resume", "--no-color"].filter((token) => token !== options.helpOmit);
	return writeNodeCommand(dir, "zcode", `
		const args = process.argv.slice(1);
		if (args.includes("--version")) { process.stdout.write(${JSON.stringify(version)}); process.exit(0); }
		if (args.includes("--help")) { process.stdout.write(${JSON.stringify(helpTokens.join(" "))}); process.exit(0); }
		let stdin = ""; process.stdin.on("data", (c) => { stdin += c; });
		process.stdin.on("end", () => {
			const events = [
				{ type: "turn.started", sessionId: "sess_root_fixture", payload: {} },
				{ type: "session.updated", sessionId: "sess_root_fixture", payload: { childSessionId: ${JSON.stringify(CHILD_SESSION)}, parentToolCallId: "call_agent1", status: "running" } },
				{ type: "turn.completed", sessionId: ${JSON.stringify(CHILD_SESSION)}, payload: { response: ${JSON.stringify(CHILD_REPORT)}, resultType: "success", usage: { inputTokens: 3720, outputTokens: 107 } } },
				{ type: "session.updated", sessionId: "sess_root_fixture", payload: { childSessionId: ${JSON.stringify(CHILD_SESSION)}, status: "completed" } },
				{ type: "turn.completed", sessionId: "sess_root_fixture", payload: { response: "DONE", resultType: "success", usage: { inputTokens: 29756, outputTokens: 237 } } },
				{ type: "result", sessionId: "sess_root_fixture", response: "DONE", usage: { inputTokens: 29756, outputTokens: 237 } },
			];
			for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");
			process.stderr.write("argv:" + JSON.stringify(args) + "stdin:" + stdin.length + "}");
			process.exit(0);
		});
	`);
}

interface LaunchHarness {
	dir: string;
	binDir: string;
	userAgentsDir: string;
	command: string;
	override?: ZCodeOverride;
}

function launchHarness(options: { fake?: Parameters<typeof writeFakeZcode>[1] } = {}): LaunchHarness {
	const dir = tempDir();
	const binDir = path.join(dir, "bin");
	fs.mkdirSync(binDir, { recursive: true });
	const userAgentsDir = path.join(dir, "user-agents");
	const command = writeFakeZcode(binDir, options.fake);
	return { dir, binDir, userAgentsDir, command };
}

describe("ZCode adapter identity and constants", () => {
	it("accepts exactly the two code-owned adapter ids", () => {
		assert.equal(isZCodeAdapterId("zcode"), true);
		assert.equal(isZCodeAdapterId("zcode-writer"), true);
		assert.equal(isZCodeAdapterId("claude-code"), false);
		assert.equal(isZCodeAdapterId(undefined), false);
	});

	it("keeps the disallow lists aligned with the retired wrapper", () => {
		assert.ok(ZCODE_DRIVER_BASE_DISALLOW.includes("Skill") && !ZCODE_DRIVER_BASE_DISALLOW.includes("Agent"), "the driver launcher keeps Agent");
		assert.ok(ZCODE_DIRECT_BASE_DISALLOW.includes("Agent"), "a direct session has no launcher to call");
		assert.deepEqual([...ZCODE_READ_ONLY_EXTRA_DISALLOW], ["Write", "Edit", "Bash"]);
	});
});

describe("resolveZCodeOverride", () => {
	const providerConfigPath = (dir: string, providerId: string): string => {
		const file = path.join(dir, "provider-config.json");
		fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, config: { defaultModelSelection: { providerId, modelId: "GLM-5.4" } } }));
		return file;
	};

	it("pins model and mapped reasoning level", () => {
		const override = resolveZCodeOverride({ model: "GLM-5.4:high", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		assert.deepEqual(override.selection, { providerId: "account:env", modelId: "GLM-5.4", reasoningLevel: "high" });
		assert.equal(override.model, "GLM-5.4");
	});

	it("maps every Pi thinking level onto low/high/max", () => {
		for (const level of ["off", "minimal", "low", "medium"] as const) {
			assert.equal(resolveZCodeOverride({ model: "GLM-5.3-Flash", thinking: level, env: { ZCODE_PROVIDER_ID: "account:env" } })?.selection?.reasoningLevel, "low", level);
		}
		assert.equal(resolveZCodeOverride({ model: "GLM-5.4", thinking: "xhigh", env: { ZCODE_PROVIDER_ID: "account:env" } })?.selection?.reasoningLevel, "high");
		assert.equal(resolveZCodeOverride({ model: "GLM-5.4", thinking: "max", env: { ZCODE_PROVIDER_ID: "account:env" } })?.selection?.reasoningLevel, "max");
	});

	it("rejects an unknown thinking level before launch", () => {
		assert.throws(() => resolveZCodeOverride({ model: "GLM-5.4", thinking: "turbo" }), /thinking/i);
	});

	it("takes a bare level on the agent's own model", () => {
		const override = resolveZCodeOverride({ model: ":low", agent: { model: "GLM-5.3-Flash" }, env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		assert.equal(override.selection?.modelId, "GLM-5.3-Flash");
		assert.equal(override.selection?.reasoningLevel, "low");
	});

	it("never passes a Pi default model through, like the Claude Code adapter", () => {
		const model = "account:bigmodel/GLM-5.4";
		const override = resolveZCodeOverride({
			model: undefined,
			agent: { model, modelSource: { type: "subagents.defaultModel", model } },
			defaultProviderConfigPath: providerConfigPath(tempDir(), "account:bigmodel"),
		});
		assert.equal(override, undefined);
	});

	it("resolves the provider id from an explicit prefix, env, or the provider config", () => {
		const explicit = resolveZCodeOverride({ model: "account:other/GLM-5.4:low" })!;
		assert.equal(explicit.selection?.providerId, "account:other");
		assert.equal(explicit.selection?.modelId, "GLM-5.4");

		const fromEnv = resolveZCodeOverride({ model: "GLM-5.4:low", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		assert.equal(fromEnv.selection?.providerId, "account:env");

		const fromConfig = resolveZCodeOverride({ model: "GLM-5.4:low", defaultProviderConfigPath: providerConfigPath(tempDir(), "account:config") })!;
		assert.equal(fromConfig.selection?.providerId, "account:config");

		assert.throws(() => resolveZCodeOverride({ model: "GLM-5.4:low", env: {}, defaultProviderConfigPath: path.join(tempDir(), "missing.json") }), /providerId/i);
	});

	it("blocks an effort above subagents.maxThinking before the child starts", () => {
		assert.throws(() => resolveZCodeOverride({ model: "GLM-5.4:max", thinkingCeiling: "low", agentName: "zcode-scout" }), /exceeds configured maximum 'low'/);
		const ok = resolveZCodeOverride({ model: "GLM-5.4:medium", thinkingCeiling: "low", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		assert.equal(ok.selection?.reasoningLevel, "low");
	});

	it("validates excludeTools: pattern-safe and never the launcher's Agent", () => {
		const override = resolveZCodeOverride({ model: "GLM-5.4:low", env: { ZCODE_PROVIDER_ID: "account:env" }, agent: { excludeTools: ["Edit", "mcp:codegraph/codegraph_explore"] } })!;
		assert.deepEqual(override.excludeTools, ["Edit", "mcp:codegraph/codegraph_explore"]);
		assert.throws(() => resolveZCodeOverride({ model: "GLM-5.4:low", env: { ZCODE_PROVIDER_ID: "account:env" }, agent: { excludeTools: ["Agent"] } }), /Agent/);
		assert.throws(() => resolveZCodeOverride({ model: "GLM-5.4:low", env: { ZCODE_PROVIDER_ID: "account:env" }, agent: { excludeTools: ["bad tool; rm"] } }), /excludeTools/);
	});
});

describe("assertZCodeModelScope", () => {
	const scopes = [{ enforce: true, allow: ["account:bigmodel/*"], origin: "modelScope" }];

	it("blocks a model outside the enforced scope and a launch without any model", () => {
		assert.throws(() => assertZCodeModelScope({ scopes, model: "GLM-5.4", agent: "zcode-scout" }), /outside the configured subagent model scope/);
		assert.throws(() => assertZCodeModelScope({ scopes, agent: "zcode-scout" }), /cannot be checked against an enforced subagent model scope/);
		assert.doesNotThrow(() => assertZCodeModelScope({ scopes, model: "account:bigmodel/GLM-5.4", agent: "zcode-scout" }));
		assert.doesNotThrow(() => assertZCodeModelScope({ scopes: [{ enforce: false, allow: ["x"] }], agent: "zcode-scout" }));
	});
});

describe("old desktop binary guard", () => {
	it("recognizes the desktop install path by string prefix", () => {
		assert.equal(looksLikeZCodeDesktopPath("/opt/ZCode/zcode"), true);
		assert.equal(looksLikeZCodeDesktopPath("/opt/ZCode/anything/bin/zcode"), true);
		assert.equal(looksLikeZCodeDesktopPath("/usr/local/bin/zcode"), false);
		assert.equal(looksLikeZCodeDesktopPath("/home/u/.local/bin/zcode"), false);
	});

	it("rejects the desktop binary and accepts a normal one", () => {
		assert.throws(() => assertNotOldZCodeDesktopBinary("/opt/ZCode/zcode"), /desktop/i);
		const normal = path.join(tempDir(), "zcode");
		fs.writeFileSync(normal, "#!/bin/sh\n", { mode: 0o755 });
		assert.doesNotThrow(() => assertNotOldZCodeDesktopBinary(normal));
	});
});

describe("resolveZCodeLaunch (driver)", () => {
	it("writes a temporary worker profile with mapped tools and the context rules", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({
			adapter: "zcode-writer",
			command: h.command,
			cwd: h.dir,
			prompt: "<System instructions>\nBe nice.\n\n<Task>\nDo the thing",
			asyncDir: h.dir,
			stepIndex: 0,
			override: resolveZCodeOverride({ model: "GLM-5.4:high", env: { ZCODE_PROVIDER_ID: "account:env" } }),
			userAgentsDir: h.userAgentsDir,
		});

		assert.equal(launch.temporaryFiles.length, 1);
		const profilePath = launch.temporaryFiles[0]!;
		assert.ok(fs.existsSync(profilePath));
		assert.match(path.basename(profilePath), /^pislim-\d+-0-[0-9a-f]+\.md$/);
		const profile = fs.readFileSync(profilePath, "utf8");
		assert.match(profile, /^---\n/);
		assert.match(profile, /injectAgentsMd: false/, "driver mode never injects the repository AGENTS.md");
		assert.match(profile, /maxTurns: 100/);
		assert.match(profile, /tools: \[.*"Read".*"Bash".*"Edit".*"Write".*"Glob".*"Grep".*"TodoWrite".*"TodoRead".*"mcp__codegraph__codegraph_explore".*"RespondToCoordinator".*\]/);
		assert.ok(profile.includes("<subagent_context_rules>"), "the context rules travel with the prompt");
		assert.ok(profile.includes("Do the thing"));

		// The root side is the launcher boilerplate: the task label travels as the
		// Agent call's description (the retired wrapper did the same), but the task
		// body never does.
		assert.match(launch.prompt, /You are a launcher, not a worker\./);
		assert.match(launch.prompt, new RegExp(`subagent_type: "${path.basename(profilePath, ".md")}"`));
		assert.ok(!launch.prompt.includes("<System instructions>"));

		const argsText = launch.args.join(" ");
		for (const token of ["--cwd", "--mode yolo", "--no-color", "--output-format stream-json", "--agent-always-background off", "--prompt", "--disallowed-tools"]) {
			assert.ok(argsText.includes(token), `argv carries ${token}`);
		}
		const disallowed = launch.args[launch.args.indexOf("--disallowed-tools") + 1]!.split(" ");
		assert.ok(ZCODE_DRIVER_BASE_DISALLOW.every((tool) => disallowed.includes(tool)));
		assert.ok(!disallowed.includes("Agent"));
		assert.ok(launch.promptFilePath === undefined, "driver mode delivers the task through the profile body");
	});

	it("honors the read-only adapter: no writer tools anywhere", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		const profile = fs.readFileSync(launch.temporaryFiles[0]!, "utf8");
		assert.match(profile, /tools: \["Read", "Glob", "Grep", "TodoWrite", "TodoRead", "mcp__codegraph__codegraph_explore", "RespondToCoordinator"\]/);
		assert.ok(!/\b"(Bash|Edit|Write)"/.test(profile.slice(0, profile.indexOf("---", 4))));
		const disallowed = launch.args[launch.args.indexOf("--disallowed-tools") + 1]!.split(" ");
		assert.ok(ZCODE_READ_ONLY_EXTRA_DISALLOW.every((tool) => disallowed.includes(tool)));
	});

	it("narrows the worker tools with excludeTools (tighten-only)", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.3-Flash:low", env: { ZCODE_PROVIDER_ID: "account:env" }, agent: { excludeTools: ["Edit"] } })!;
		const launch = resolveZCodeLaunch({ adapter: "zcode-writer", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, override, userAgentsDir: h.userAgentsDir });
		const profile = fs.readFileSync(launch.temporaryFiles[0]!, "utf8");
		assert.match(profile, /tools: \[/);
		assert.ok(!/tools: \[[^\]]*"Edit"/.test(profile), "Edit must be excluded from the worker profile");
		assert.match(profile, /tools: \[[^\]]*"Write"/, "excludeTools only removes what it names");
	});

	it("sweeps stale worker profiles older than 7 days before writing a new one", () => {
		const h = launchHarness();
		fs.mkdirSync(h.userAgentsDir, { recursive: true });
		const stale = path.join(h.userAgentsDir, "pislim-999-9-deadbeef.md");
		fs.writeFileSync(stale, "---\nname: pislim-999-9-deadbeef\n---\nold");
		const fresh = path.join(h.userAgentsDir, "pislim-998-8-cafebabe.md");
		fs.writeFileSync(fresh, "---\nname: pislim-998-8-cafebabe\n---\nnew");
		const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000);
		fs.utimesSync(stale, eightDaysAgo, eightDaysAgo);
		resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		assert.equal(fs.existsSync(stale), false, "week-old worker profiles are swept");
		assert.equal(fs.existsSync(fresh), true, "current profiles stay");
	});

	it("writes the temporary provider config only when a model selection exists", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.4:high", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 3, override, userAgentsDir: h.userAgentsDir });
		assert.equal(launch.temporaryDirectories.length, 1);
		const configFile = launch.environment.values?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? "";
		assert.equal(configFile, path.join(launch.temporaryDirectories[0]!, "provider-config.json"));
		const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
		assert.equal(config.schemaVersion, 1);
		assert.deepEqual(config.config.defaultModelSelection, { providerId: "account:env", modelId: "GLM-5.4", options: { reasoningLevel: "high" } });
		assert.ok(fs.statSync(launch.temporaryDirectories[0]!).mode & 0o700, "the temp config directory is private");

		const without = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 4, userAgentsDir: h.userAgentsDir });
		assert.equal(without.temporaryDirectories.length, 0);
		assert.equal(without.environment.values?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, undefined);
	});
});

describe("resolveZCodeLaunch (direct and resume)", () => {
	it("delivers the prompt inline with the context rules and no worker profile", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "Task body", asyncDir: h.dir, stepIndex: 0, strategy: "direct", userAgentsDir: h.userAgentsDir });
		assert.equal(launch.temporaryFiles.length, 0);
		assert.equal(launch.promptFilePath, undefined);
		assert.equal(launch.prompt, "Task body\n\n<subagent_context_rules>\nEvery step of this run pays for its whole conversation again, so keep what enters it small.\n- Read returns at most about 64 KB (roughly 1,000-1,600 lines) and silently drops the rest. Check the size first (`wc -c`, `wc -l`). Files over 30 KB: locate what you need with `grep -n`, then read only those line ranges (`offset` / `limit`, 400 lines at a time).\n- Read each file once and reuse what is already in this conversation; do not read again to confirm.\n- Bound command output: `| head -n 80`, `| tail -n 80`, `wc -l`; `git log --oneline -n 20`, `git diff --stat`, `rg -n <pattern> <dir> | head -n 60`. Never `cat` a whole file.\n- Search before reading (`rg -n` / `grep -rn` with a directory); in a repo with a `.codegraph/` directory use `codegraph explore \"...\"` first.\n- Long reports, logs and generated material go to files on disk; excerpts pasted into the conversation stay under 60 lines.\n</subagent_context_rules>\n");
		const argsText = launch.args.join(" ");
		assert.ok(argsText.includes("--prompt"));
		assert.ok(!argsText.includes("--agent-always-background"), "direct mode runs no launcher agent");
		assert.ok(ZCODE_DIRECT_BASE_DISALLOW.every((tool) => launch.args[launch.args.indexOf("--disallowed-tools") + 1]!.split(" ").includes("Agent")));
	});

	it("moves prompts over 100 KiB into an --attach file instead of argv", () => {
		const h = launchHarness();
		const bigPrompt = "<Task>\n" + "x".repeat(110_000);
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: bigPrompt, asyncDir: h.dir, stepIndex: 1, strategy: "direct", userAgentsDir: h.userAgentsDir });
		assert.ok(launch.promptFilePath, "the runner writes this file itself");
		assert.ok(launch.prompt.includes("xxxxx"), "the runner writes the full prompt into the attach file");
		assert.ok(!launch.args.join(" ").includes("xxxxx"), "the giant prompt never enters argv");
		assert.equal(launch.args[launch.args.indexOf("--attach") + 1], launch.promptFilePath);
		assert.match(launch.args[launch.args.indexOf("--prompt") + 1] ?? "", /完整阅读附件/);
	});

	it("resume runs direct, passes --resume, and creates no driver artifacts", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.4:low", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "Follow-up", asyncDir: h.dir, stepIndex: 0, override, resumeSessionId: CHILD_SESSION, userAgentsDir: h.userAgentsDir });
		const argsText = launch.args.join(" ");
		assert.ok(argsText.includes(`--resume ${CHILD_SESSION}`));
		assert.equal(launch.temporaryFiles.length, 0, "D1=B: resume does not create a driver profile");
		assert.equal(launch.temporaryDirectories.length, 0, "resume keeps the session's own model choice");
		assert.match(launch.prompt, /Follow-up/);
		assert.ok(!argsText.includes("--agent-always-background"));
	});
});

describe("budgets and binary selection", () => {
	it("rejects a toolBudget as unsupported instead of ignoring it", () => {
		const h = launchHarness();
		assert.throws(() => resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, toolBudget: { requests: 5 } }), /unsupported/);
		assert.match(toolBudgetUnsupportedError({ requests: 5 }), /unsupported/);
	});

	it("prefers ZCODE_CLI_BIN over the bare command name", () => {
		const h = launchHarness();
		const bin = writeFakeZcode(tempDir("zcbin-"));
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: "zcode", cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, env: { ZCODE_CLI_BIN: bin } });
		assert.equal(launch.command, bin);
	});
});

describe("preflight spec", () => {
	it("validates a semver version and the fixed help tokens, never --output-format help text", async () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		assert.match(launch.preflight.versionArgs.join(" "), /--version$/);
		assert.match(launch.preflight.helpArgs.join(" "), /--help$/);
		const validate = launch.preflight.validate!;
		assert.doesNotThrow(() => validate({ binaryPath: h.command, binaryMtimeMs: 0, version: "4.2.0", help: "zcode usage --prompt --cwd --mode --disallowed-tools --agent-always-background --attach --resume --no-color", cacheHit: false }));
		assert.throws(() => validate({ binaryPath: h.command, binaryMtimeMs: 0, version: "not-semver", help: "", cacheHit: false }));
		assert.doesNotThrow(() => validate({ binaryPath: h.command, binaryMtimeMs: 0, version: "4.2.0", help: "--output-format stream-json zcode --prompt --cwd --mode --disallowed-tools --agent-always-background --attach --resume --no-color", cacheHit: false }), "--output-format must not be required help text");
		assert.throws(() => validate({ binaryPath: h.command, binaryMtimeMs: 0, version: "4.2.0", help: "zcode usage --prompt --cwd --mode --agent-always-background --attach --resume --no-color", cacheHit: false }), /--disallowed-tools/);
	});
});

describe("createZCodeJsonlParser hooks", () => {
	it("classifies ephemeral deltas and decides raw-log lines", () => {
		const parser = createZCodeJsonlParser();
		assert.equal(parser.isEphemeralDeltaLine?.(`{"type":"model.streaming","payload":{"kind":"reasoning_delta"}}`), true);
		assert.equal(parser.isEphemeralDeltaLine?.(`{"type":"model.streaming","payload":{"kind":"text_delta"}}`), true);
		assert.equal(parser.isEphemeralDeltaLine?.(`{"type":"model.streaming","payload":{"kind":"tool_input_delta"}}`), true);
		assert.equal(parser.isEphemeralDeltaLine?.(`{"type":"model.streaming","payload":{"kind":"start"}}`), false);
		assert.equal(parser.isEphemeralDeltaLine?.(`{"type":"turn.completed"}`), false);
		assert.equal(parser.shouldLogLine?.(`{"type":"model.streaming"}`), false, "streaming deltas never enter the raw stdout log");
		assert.equal(parser.shouldLogLine?.(`{"type":"turn.completed"}`), true);
	});

	it("skips oversized non-terminal lines and never a terminal one", () => {
		const parser = createZCodeJsonlParser({ strategy: "driver" });
		assert.ok(parser.skipOversizedLine?.(`{"type":"tool.updated","payload":{"kind":"result"`, 900_000));
		assert.ok(parser.skipOversizedLine?.(`{"type":"session.updated","payload"`, 900_000));
		assert.ok(parser.skipOversizedLine?.(`{"type":"model.streaming","payload":{"kind":"tool_call"`, 900_000));
		assert.equal(parser.skipOversizedLine?.(`{"type":"turn.completed","payload"`, 900_000), undefined);
		assert.equal(parser.skipOversizedLine?.(`{"type":"result"`, 900_000), undefined);
	});

	it("routes stderr through the 1308 quota check", () => {
		const parser = createZCodeJsonlParser({ strategy: "driver" });
		assert.equal(parser.parseStderr?.("benign"), undefined);
		assert.ok(parser.parseStderr?.("ProviderBusinessError: [1308] 额度已用尽"));
		assert.match(parser.getImmediateAbortTerminal?.()?.error ?? "", /1308/);
	});

	it("feeds the translator and surfaces the final report", () => {
		const parser = createZCodeJsonlParser({ strategy: "driver" });
		for (const line of fs.readFileSync(path.join(import.meta.dirname, "../fixtures/zcode/driver-smoke.jsonl"), "utf8").trim().split("\n")) {
			parser.parseLine(line);
		}
		const terminal = parser.finish();
		assert.equal(terminal?.state, "completed");
		assert.match(terminal?.output ?? "", /TodoRead/);
	});
});

describe("end-to-end launch against the fake zcode (driver)", () => {
	it("runs the fake CLI, returns the child report, and cleans the temp config", async () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.3-Flash:high", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "<System instructions>\nBe nice.\n\n<Task>\nDo the thing", asyncDir: h.dir, stepIndex: 0, override, userAgentsDir: h.userAgentsDir });
		const configDir = launch.temporaryDirectories[0]!;
		assert.ok(fs.existsSync(path.join(configDir, "provider-config.json")));
		const profilePath = launch.temporaryFiles[0]!;

		// runExternalCli mkdirSynces temporaryDirectories non-recursively, so the
		// adapter-created config directory is removed first here; slice 2 wires the
		// temporaryFiles list into the runner, which must tolerate existing dirs.
		fs.rmSync(configDir, { recursive: true, force: true });
		const result = await runExternalCli({
			command: launch.command,
			args: launch.args,
			cwd: h.dir,
			prompt: launch.prompt,
			asyncDir: h.dir,
			stepIndex: 0,
			promptFilePath: launch.promptFilePath,
			temporaryDirectories: launch.temporaryDirectories,
			environment: launch.environment,
			preflight: launch.preflight,
			parser: launch.parser,
		});
		assert.equal(result.exitCode, 0);
		assert.equal(result.output, CHILD_REPORT);
		assert.equal(result.parserTerminal?.state, "completed");
		assert.equal(launch.parser.getExternalSessionId?.(), CHILD_SESSION);
		assert.equal(launch.parser.getUsage?.().child.inputTokens, 3720);
		assert.ok(!fs.existsSync(configDir), "runExternalCli removes temporaryDirectories");
		assert.ok(fs.existsSync(profilePath), "slice-1 runner does not yet consume temporaryFiles; slice 2 wires the cleanup");
	});

	it("fails the launch when the fake CLI help lacks a required token", async () => {
		const h = launchHarness({ fake: { helpOmit: "--agent-always-background" } });
		const launch = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		const result = await runExternalCli({
			command: launch.command,
			args: launch.args,
			cwd: h.dir,
			prompt: launch.prompt,
			asyncDir: h.dir,
			stepIndex: 0,
			environment: launch.environment,
			preflight: launch.preflight,
			parser: launch.parser,
		});
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /--agent-always-background/);
		assert.ok(fs.existsSync(launch.temporaryFiles[0] ?? h.dir), "slice-1 runner does not yet clean temporaryFiles on a failed preflight");
	});
});
