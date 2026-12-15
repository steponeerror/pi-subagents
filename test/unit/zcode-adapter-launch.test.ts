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
	validateExcludeTools,
	ZCODE_DIRECT_BASE_DISALLOW,
	ZCODE_DRIVER_BASE_DISALLOW,
	ZCODE_KNOWN_DIRECT_TOOLS,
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
		// The ceiling compares the requested Pi level (P2-6 ruling), not the mapped ZCode level.
		assert.throws(() => resolveZCodeOverride({ model: "GLM-5.4:medium", thinkingCeiling: "low", agentName: "zcode-scout" }), /Thinking level 'medium' exceeds configured maximum 'low'/);
		const ok = resolveZCodeOverride({ model: "GLM-5.4:low", thinkingCeiling: "low", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		assert.equal(ok.selection?.reasoningLevel, "low");
	});

	it("validates an explicit thinking request even when the model suffix carries a level (P2-7)", () => {
		assert.throws(() => resolveZCodeOverride({ model: "GLM-5.4:high", thinking: "turbo", env: { ZCODE_PROVIDER_ID: "account:env" } }), /Invalid ZCode thinking level/);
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
			inheritProjectContext: true,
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
		assert.match(profile, /injectAgentsMd: true/, "the worker profile mirrors inheritProjectContext: true");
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

	it("mirrors the agent's inheritProjectContext into the worker profile's injectAgentsMd", () => {
		const h = launchHarness();
		const inherit = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, inheritProjectContext: true, userAgentsDir: h.userAgentsDir });
		assert.match(fs.readFileSync(inherit.temporaryFiles[0]!, "utf8"), /^injectAgentsMd: true$/m, "inheritProjectContext: true asks ZCode to inject the working directory's repository instructions");
		const exclude = resolveZCodeLaunch({ adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 1, inheritProjectContext: false, userAgentsDir: h.userAgentsDir });
		assert.match(fs.readFileSync(exclude.temporaryFiles[0]!, "utf8"), /^injectAgentsMd: false$/m, "inheritProjectContext: false keeps the worker free of repository instructions");
	});

	it("honors the read-only adapter: no writer tools anywhere", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		const profile = fs.readFileSync(launch.temporaryFiles[0]!, "utf8");
		assert.match(profile, /tools: \["Read", "Glob", "Grep", "TodoWrite", "TodoRead", "mcp__codegraph__codegraph_explore", "RespondToCoordinator"\]/);
		assert.ok(!/\b"(Bash|Edit|Write)"/.test(profile.slice(0, profile.indexOf("---", 4))));
		const disallowed = launch.args[launch.args.indexOf("--disallowed-tools") + 1]!.split(" ");
		assert.ok(ZCODE_READ_ONLY_EXTRA_DISALLOW.every((tool) => disallowed.includes(tool)));
	});

	it("narrows the worker tools with excludeTools (tighten-only)", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.3-Flash:low", env: { ZCODE_PROVIDER_ID: "account:env" }, agent: { excludeTools: ["Edit"] } })!;
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode-writer", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, override, userAgentsDir: h.userAgentsDir });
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
		resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		assert.equal(fs.existsSync(stale), false, "week-old worker profiles are swept");
		assert.equal(fs.existsSync(fresh), true, "current profiles stay");
	});

	it("writes the temporary provider config only when a model selection exists", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.4:high", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 3, override, userAgentsDir: h.userAgentsDir });
		assert.equal(launch.temporaryDirectories.length, 1);
		const configFile = launch.environment.values?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? "";
		assert.equal(configFile, path.join(launch.temporaryDirectories[0]!, "provider-config.json"));
		const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
		assert.equal(config.schemaVersion, 1);
		assert.deepEqual(config.config.defaultModelSelection, { providerId: "account:env", modelId: "GLM-5.4", options: { reasoningLevel: "high" } });
		assert.ok(fs.statSync(launch.temporaryDirectories[0]!).mode & 0o700, "the temp config directory is private");

		const without = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 4, userAgentsDir: h.userAgentsDir });
		assert.equal(without.temporaryDirectories.length, 0);
		assert.equal(without.environment.values?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, undefined);
	});
});

describe("resolveZCodeLaunch (direct and resume)", () => {
	it("delivers the prompt inline with the context rules and no worker profile", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "Task body", asyncDir: h.dir, stepIndex: 0, strategy: "direct", userAgentsDir: h.userAgentsDir });
		assert.equal(launch.temporaryFiles.length, 0);
		assert.equal(launch.promptFilePath, undefined);
		assert.equal(launch.prompt, "Task body\n\n<subagent_context_rules>\nEvery step of this run pays for its whole conversation again, so keep what enters it small.\n- Read returns at most about 64 KB (roughly 1,000-1,600 lines) and silently drops the rest. Check the size first (`wc -c`, `wc -l`). Files over 30 KB: locate what you need with `grep -n`, then read only those line ranges (`offset` / `limit`, 400 lines at a time).\n- Read each file once and reuse what is already in this conversation; do not read again to confirm.\n- Bound command output: `| head -n 80`, `| tail -n 80`, `wc -l`; `git log --oneline -n 20`, `git diff --stat`, `rg -n <pattern> <dir> | head -n 60`. Never `cat` a whole file.\n- Search before reading (`rg -n` / `grep -rn` with a directory); in a repo with a `.codegraph/` directory use `codegraph explore \"...\"` first.\n- Long reports, logs and generated material go to files on disk; excerpts pasted into the conversation stay under 60 lines.\n</subagent_context_rules>\n");
		const argsText = launch.args.join(" ");
		assert.ok(argsText.includes("--prompt"));
		assert.ok(!argsText.includes("--agent-always-background"), "direct mode runs no launcher agent");
		assert.ok(ZCODE_DIRECT_BASE_DISALLOW.every((tool) => launch.args[launch.args.indexOf("--disallowed-tools") + 1]!.split(" ").includes(tool)), "every base denylist entry is denied in direct mode");
	});

	it("moves prompts over 100 KiB into an --attach file instead of argv", () => {
		const h = launchHarness();
		const bigPrompt = "<Task>\n" + "x".repeat(110_000);
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: bigPrompt, asyncDir: h.dir, stepIndex: 1, strategy: "direct", userAgentsDir: h.userAgentsDir });
		assert.ok(launch.promptFilePath, "the runner writes this file itself");
		assert.ok(launch.prompt.includes("xxxxx"), "the runner writes the full prompt into the attach file");
		assert.ok(!launch.args.join(" ").includes("xxxxx"), "the giant prompt never enters argv");
		assert.equal(launch.args[launch.args.indexOf("--attach") + 1], launch.promptFilePath);
		assert.match(launch.args[launch.args.indexOf("--prompt") + 1] ?? "", /完整阅读附件/);
	});

	it("resume runs direct, passes --resume, and creates no driver artifacts", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.4:low", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "Follow-up", asyncDir: h.dir, stepIndex: 0, override, resumeSessionId: CHILD_SESSION, userAgentsDir: h.userAgentsDir });
		const argsText = launch.args.join(" ");
		assert.ok(argsText.includes(`--resume ${CHILD_SESSION}`));
		assert.equal(launch.temporaryFiles.length, 0, "D1=B: resume does not create a driver profile");
		// A resume writes the same per-run provider config as a first launch (model pin +
		// context-window overlay) into ONE temporary directory; ZCode derives the resumed
		// session's compaction window from that runtime model. No model flag is sent.
		assert.equal(launch.temporaryDirectories.length, 1, "resume writes one per-run provider config directory");
		assert.ok(!argsText.includes("--model"), "the resumed session keeps its saved model: no --model flag");
		assert.match(launch.prompt, /Follow-up/);
		assert.ok(!argsText.includes("--agent-always-background"));
		// D2 premises: a resumed launch narrows tools by the direct denylist, so the
		// launcher Agent tool stays denied...
		const disallowed = launch.args[launch.args.indexOf("--disallowed-tools") + 1]!.split(" ");
		assert.ok(disallowed.includes("Agent"), "the launcher's Agent tool stays denied on resume");
		// ...and a whitelisted writer agent (zcode-writer, tools: [read, grep]) denies
		// every other known direct tool, so the resumed tool surface matches the
		// first run's whitelist...
		const writerLaunch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode-writer", command: h.command, cwd: h.dir, prompt: "Follow-up", asyncDir: h.dir, stepIndex: 0, resumeSessionId: CHILD_SESSION, userAgentsDir: h.userAgentsDir, tools: ["read", "grep"] });
		const writerDisallowed = writerLaunch.args[writerLaunch.args.indexOf("--disallowed-tools") + 1]!.split(" ");
		for (const tool of ZCODE_KNOWN_DIRECT_TOOLS) {
			const kept = tool === "Read" || tool === "Grep";
			assert.equal(writerDisallowed.includes(tool), !kept, `resumed zcode-writer: whitelisted ${tool} stays allowed; every other known tool must be denied`);
		}
		// ...while the read-only adapter keeps denying its three write tools on resume.
		const readOnlyLaunch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "Follow-up", asyncDir: h.dir, stepIndex: 0, resumeSessionId: CHILD_SESSION, userAgentsDir: h.userAgentsDir });
		const readOnlyDisallowed = readOnlyLaunch.args[readOnlyLaunch.args.indexOf("--disallowed-tools") + 1]!.split(" ");
		assert.ok(ZCODE_READ_ONLY_EXTRA_DISALLOW.every((tool) => readOnlyDisallowed.includes(tool)), "resumed zcode (read-only) must still deny Write, Edit, and Bash");
	});

	it("fails a resume launch whose prompt exceeds the 100 KiB inline limit", () => {
		const h = launchHarness();
		const bigPrompt = "<Task>\n" + "x".repeat(110_000);
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: bigPrompt, asyncDir: h.dir, stepIndex: 0, resumeSessionId: CHILD_SESSION, userAgentsDir: h.userAgentsDir }),
			/exceeds/,
			"resume cannot fall back to --attach, so an oversized follow-up must fail before the CLI starts",
		);
	});

	it("narrows a direct launch by denying the known tools the whitelist omits (P1-1)", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode-writer", command: h.command, cwd: h.dir, prompt: "Task body", asyncDir: h.dir, stepIndex: 0, strategy: "direct", userAgentsDir: h.userAgentsDir, tools: ["read", "grep"] });
		assert.equal(launch.temporaryFiles.length, 0, "direct mode writes no worker profile even with a whitelist");
		const disallowed = launch.args[launch.args.indexOf("--disallowed-tools") + 1]!.split(" ");
		for (const tool of ZCODE_KNOWN_DIRECT_TOOLS) {
			const kept = tool === "Read" || tool === "Grep";
			assert.equal(disallowed.includes(tool), !kept, `whitelisted ${tool} must stay allowed; every other known tool must be denied`);
		}
		assert.ok(disallowed.includes("Agent"), "the launcher's Agent tool stays denied in direct mode");
		assert.ok(!disallowed.includes("RespondToCoordinator"), "RespondToCoordinator is never denied");
		assert.ok(!launch.args.includes("--attach"), "a short direct prompt still travels inline");
	});

	it("leaves the direct argv byte-identical when no tools whitelist is given (P1-1)", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "Task body", asyncDir: h.dir, stepIndex: 0, strategy: "direct", userAgentsDir: h.userAgentsDir });
		assert.deepEqual(launch.args, [
			"--cwd", h.dir,
			"--mode", "yolo",
			"--no-color",
			"--output-format", "stream-json",
			"--prompt", "Task body\n\n<subagent_context_rules>\nEvery step of this run pays for its whole conversation again, so keep what enters it small.\n- Read returns at most about 64 KB (roughly 1,000-1,600 lines) and silently drops the rest. Check the size first (`wc -c`, `wc -l`). Files over 30 KB: locate what you need with `grep -n`, then read only those line ranges (`offset` / `limit`, 400 lines at a time).\n- Read each file once and reuse what is already in this conversation; do not read again to confirm.\n- Bound command output: `| head -n 80`, `| tail -n 80`, `wc -l`; `git log --oneline -n 20`, `git diff --stat`, `rg -n <pattern> <dir> | head -n 60`. Never `cat` a whole file.\n- Search before reading (`rg -n` / `grep -rn` with a directory); in a repo with a `.codegraph/` directory use `codegraph explore \"...\"` first.\n- Long reports, logs and generated material go to files on disk; excerpts pasted into the conversation stay under 60 lines.\n</subagent_context_rules>\n",
			"--disallowed-tools", [...ZCODE_DIRECT_BASE_DISALLOW, ...ZCODE_READ_ONLY_EXTRA_DISALLOW].join(" "),
		]);
	});

	it("fails a direct launch whose whitelist maps to no ZCode tool (P1-1)", () => {
		const h = launchHarness();
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, strategy: "direct", userAgentsDir: h.userAgentsDir, tools: ["contact_supervisor"] }),
			/maps to no ZCode tools/,
			"direct mode runs the same mapping checks as driver before the CLI starts",
		);
	});

	it("refuses a lowercase agent entry in a direct launch's whitelist (P1-1)", () => {
		const h = launchHarness();
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, strategy: "direct", userAgentsDir: h.userAgentsDir, tools: ["agent"] }),
			/cannot include 'Agent'/,
		);
	});
});

describe("budgets and binary selection", () => {
	it("rejects a toolBudget as unsupported instead of ignoring it", () => {
		const h = launchHarness();
		assert.throws(() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, toolBudget: { requests: 5 } }), /unsupported/);
		assert.match(toolBudgetUnsupportedError({ requests: 5 }), /unsupported/);
	});

	it("prefers ZCODE_CLI_BIN over the bare command name", () => {
		const h = launchHarness();
		const bin = writeFakeZcode(tempDir("zcbin-"));
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: "zcode", cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, env: { ZCODE_CLI_BIN: bin } });
		assert.equal(launch.command, bin);
	});
});

describe("preflight spec", () => {
	it("validates a semver version and the fixed help tokens, never --output-format help text", async () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		assert.match(launch.preflight.versionArgs.join(" "), /--version$/);
		assert.match(launch.preflight.helpArgs.join(" "), /--help$/);
		const validate = launch.preflight.validate!;
		assert.doesNotThrow(() => validate({ binaryPath: h.command, binaryMtimeMs: 0, version: "4.2.0", help: "zcode usage --prompt --cwd --mode --disallowed-tools --agent-always-background --attach --resume --no-color", cacheHit: false }));
		assert.throws(() => validate({ binaryPath: h.command, binaryMtimeMs: 0, version: "not-semver", help: "", cacheHit: false }));
		assert.doesNotThrow(() => validate({ binaryPath: h.command, binaryMtimeMs: 0, version: "4.2.0", help: "--output-format stream-json zcode --prompt --cwd --mode --disallowed-tools --agent-always-background --attach --resume --no-color", cacheHit: false }), "--output-format must not be required help text");
		assert.throws(() => validate({ binaryPath: h.command, binaryMtimeMs: 0, version: "4.2.0", help: "zcode usage --prompt --cwd --mode --agent-always-background --attach --resume --no-color", cacheHit: false }), /--disallowed-tools/);
	});

	it("requires --agent-always-background only for driver launches (P2-1)", () => {
		const h = launchHarness();
		const driver = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		const direct = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, strategy: "direct", userAgentsDir: h.userAgentsDir });
		const mk = (help: string) => ({ binaryPath: h.command, binaryMtimeMs: 0, version: "4.2.0", help, cacheHit: false });
		const fullHelp = "zcode usage --prompt --cwd --mode --disallowed-tools --agent-always-background --attach --resume --no-color";
		const noAlwaysBackground = fullHelp.replace("--agent-always-background ", "");
		assert.doesNotThrow(() => direct.preflight.validate!(mk(noAlwaysBackground)), "direct launches never pass --agent-always-background, so help need not document it");
		assert.doesNotThrow(() => driver.preflight.validate!(mk(fullHelp)));
		assert.throws(() => driver.preflight.validate!(mk(noAlwaysBackground)), /--agent-always-background/);
		// Both strategies deliver the disallow list and can receive an oversized prompt.
		const noAttach = fullHelp.replace("--attach ", "");
		assert.throws(() => direct.preflight.validate!(mk(noAttach)), /--attach/);
		const noDisallowed = noAttach.replace("--disallowed-tools ", "");
		assert.throws(() => direct.preflight.validate!(mk(noDisallowed)), /--disallowed-tools/);
	});
});

describe("createZCodeJsonlParser hooks", () => {
	it("classifies ephemeral deltas by the real line shape (eventId first, type last)", () => {
		const parser = createZCodeJsonlParser();
		const streaming = (kind: string): string => `{"eventId":"9f8b","payload":{"assistantMessageId":"msg_1","kind":"${kind}","delta":"x"},"seq":1,"sessionId":"sess_root","timestamp":0,"traceId":"t","turnId":"u","type":"model.streaming"}`;
		assert.equal(parser.isEphemeralDeltaLine?.(streaming("reasoning_delta").slice(0, 512)), true);
		assert.equal(parser.isEphemeralDeltaLine?.(streaming("text_delta").slice(0, 512)), true);
		assert.equal(parser.isEphemeralDeltaLine?.(streaming("tool_input_delta").slice(0, 512)), true);
		// A tool_call streaming line carries the same assistantMessageId lead.
		const toolCallStream = `{"eventId":"9f8b","payload":{"assistantMessageId":"msg_1","kind":"tool_call","toolCallId":"call_1","toolName":"Read"},"type":"model.streaming"}`;
		assert.equal(parser.isEphemeralDeltaLine?.(toolCallStream.slice(0, 512)), true);
		const toolUpdated = `{"eventId":"9f8b","payload":{"toolCallId":"call_1","toolName":"Read","kind":"result","result":"ok"},"type":"tool.updated"}`;
		assert.equal(parser.isEphemeralDeltaLine?.(toolUpdated.slice(0, 512)), false);
		const turnCompleted = `{"eventId":"9f8b","payload":{"usage":{}},"sessionId":"sess_root","type":"turn.completed"}`;
		assert.equal(parser.isEphemeralDeltaLine?.(turnCompleted.slice(0, 512)), false);
		// The retired type-first shape is not what ZCode writes; it must not match.
		assert.equal(parser.isEphemeralDeltaLine?.(`{"type":"model.streaming","payload":{"kind":"reasoning_delta"}}`), false, "artificial type-first lines are not the real shape");
		assert.equal(parser.shouldLogLine?.(streaming("reasoning_delta")), false, "streaming deltas never enter the raw stdout log");
		assert.equal(parser.shouldLogLine?.(turnCompleted), true);
	});

	it("skips an oversized tool.updated line by its real prefix and closes the tool with a placeholder", () => {
		const events: Array<{ type?: string; toolCallId?: string; message?: { role?: string; isError?: boolean; content?: Array<{ text?: string }> } }> = [];
		const parser = createZCodeJsonlParser({ strategy: "driver", callbacks: { onChildEvent: (event) => events.push(event) } });
		const prefix = `{"eventId":"9f8b","payload":{"toolCallId":"call_big","toolName":"Read","kind":"result","result":"${"x".repeat(200)}`;
		const progress = parser.skipOversizedLine?.(prefix, 400_000);
		assert.ok(progress, "a real-shape oversized tool.updated line is skipped");
		assert.match(progress.message ?? "", /400000 bytes/);
		const ended = events.find((event) => event.type === "tool_execution_end" && event.toolCallId === "call_big");
		assert.ok(ended, "the oversized tool is closed so nothing stays in flight");
		const resultMessage = events.find((event) => event.type === "message_end" && event.message?.toolCallId === "call_big");
		assert.equal(resultMessage?.message?.isError, true);
		assert.match(resultMessage?.message?.content?.[0]?.text ?? "", /oversized line skipped/);

		// Other families are never skipped; the runner's size error stands.
		const streamingPrefix = `{"eventId":"9f8b","payload":{"assistantMessageId":"msg_1","kind":"reasoning_delta"`;
		assert.equal(parser.skipOversizedLine?.(streamingPrefix, 400_000), undefined, "oversized streaming lines are ephemeral, not skipped tools");
		assert.equal(parser.skipOversizedLine?.(`{"eventId":"9f8b","payload":{"usage":{}},"type":"turn.completed"`, 400_000), undefined);
		assert.equal(parser.skipOversizedLine?.(`{"eventId":"9f8b","payload":{"response":"x"},"type":"result"`, 400_000), undefined);
		assert.equal(parser.skipOversizedLine?.(`{"type":"tool.updated","payload":{"kind":"result"`, 900_000), undefined, "artificial type-first lines are not the real shape");
	});

	it("routes stderr through the 1308 quota check", () => {
		const parser = createZCodeJsonlParser({ strategy: "driver" });
		assert.equal(parser.parseStderr?.("benign\n"), undefined);
		assert.ok(parser.parseStderr?.("ProviderBusinessError: [1308] 额度已用尽"));
		assert.match(parser.getImmediateAbortTerminal?.()?.error ?? "", /1308/);
	});

	it("matches the 1308 marker across a stderr chunk boundary (P2-8)", () => {
		const parser = createZCodeJsonlParser({ strategy: "driver" });
		// One line split mid-marker: the rolling tail reassembles it, and the ^
		// anchor holds because the line itself starts with the marker.
		assert.equal(parser.parseStderr?.("ProviderBusinessErro"), undefined, "first chunk alone is not a quota failure");
		assert.ok(parser.parseStderr?.("r: [1308] 额度将在 2026-12-16 05:00:00 重置"));
		assert.match(parser.getImmediateAbortTerminal?.()?.error ?? "", /1308/);
	});

	it("reports the model in direct mode from the real payload shapes (P2-3)", () => {
		const attempts: Array<{ model?: string; thinking?: string }> = [];
		const parser = createZCodeJsonlParser({ strategy: "direct", callbacks: { onAttemptStart: (attempt) => attempts.push({ ...attempt }) } });
		// turn.started carries the launch intent's model selection.
		parser.parseLine(`{"eventId":"e1","payload":{"intent":{"modelSelection":{"providerId":"account:x","modelId":"GLM-5.4","options":{"reasoningLevel":"high"}}},"turnNumber":0},"sessionId":"sess_root","type":"turn.started"}`);
		// session.updated carries the model as flat payload fields.
		parser.parseLine(`{"eventId":"e2","payload":{"modelId":"GLM-5.3-Flash","providerId":"account:y","modelCall":1},"sessionId":"sess_root","type":"session.updated"}`);
		assert.deepEqual(attempts, [
			{ model: "GLM-5.3-Flash", thinking: "high", contextLimit: undefined },
		], "one attempt with the observed model; the flat payload fields must be read too");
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

describe("launch surface review fixes", () => {
	it("keeps --disallowed-tools on the --attach path for a huge prompt (P1-1)", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x".repeat(120_000), asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
		const direct = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x".repeat(120_000), asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, strategy: "direct" });
		assert.ok(direct.args.includes("--attach"), "a 120 KiB direct prompt travels as an attach file");
		const disallowed = direct.args[direct.args.indexOf("--disallowed-tools") + 1] ?? "";
		assert.ok(disallowed.includes("Bash"), `the read-only adapter must still disallow Bash on the attach path, got ${JSON.stringify(disallowed)}`);
		assert.ok(disallowed.includes("Agent"), "the launcher's Agent tool stays disallowed in direct mode");
	});

	it("clears a stale provider-config.json from a previous crashed run (P2-4)", () => {
		const h = launchHarness();
		const common = { inheritProjectContext: false, adapter: "zcode" as const, command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, override: { selection: { providerId: "account:env", modelId: "GLM-5.4", reasoningLevel: "low" as const }, model: "GLM-5.4" } };
		const first = resolveZCodeLaunch(common);
		assert.equal(first.temporaryDirectories.length, 1);
		// Same asyncDir + stepIndex: the fixed scratch directory already holds a config.
		const second = resolveZCodeLaunch(common);
		assert.ok(fs.existsSync(path.join(second.temporaryDirectories[0]!, "provider-config.json")), "the stale config is replaced, not an EEXIST failure");
	});

	it("maps the agent tools whitelist into the worker profile, dropping Pi-only names (P1-3)", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode-writer", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, tools: ["read", "ls", "contact_supervisor", "mcp:codegraph/codegraph_explore"] });
		const profile = fs.readFileSync(launch.temporaryFiles[0]!, "utf-8");
		assert.match(profile, /tools: \["Read", "Bash", "mcp__codegraph__codegraph_explore", "RespondToCoordinator"\]/);
		assert.doesNotMatch(profile, /"Glob"|"Grep"|"TodoWrite"|contact_supervisor/, "the whitelist never widens to the default set and Pi-only names are dropped");
	});

	it("sweeps write tools out of a read-only whitelist before they reach the worker profile", () => {
		const h = launchHarness();
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, tools: ["read", "write", "edit"] });
		const profile = fs.readFileSync(launch.temporaryFiles[0]!, "utf-8");
		assert.match(profile, /tools: \["Read", "RespondToCoordinator"\]/, "Read survives the sweep, so the whitelist still maps and the launch does not throw");
		assert.ok(!/"(Write|Edit|Bash)"/.test(profile), "the read-only adapter never carries write tools, whitelist or not");
	});

	it("fails a read-only launch whose whitelist holds nothing but write tools", () => {
		const h = launchHarness();
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, tools: ["write"] }),
			/maps to no ZCode tools/,
			"after the read-only sweep an all-write whitelist is empty, so it fails closed",
		);
	});

	it("fails the launch when the whitelist maps to no ZCode tool (P1-3)", () => {
		const h = launchHarness();
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, tools: ["contact_supervisor"] }),
			/maps to no ZCode tools/,
			"an all-unmapped whitelist must fail instead of falling back to the full set or handing ZCode an empty list",
		);
	});

	it("refuses wildcard excludeTools entries (P2-5)", () => {
		assert.throws(() => validateExcludeTools(["Bash*"]), /Invalid ZCode excludeTools entry/);
	});

	it("refuses an Agent entry in the tools whitelist (P2-1)", () => {
		const h = launchHarness();
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode-writer", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, tools: ["Agent"] }),
			/cannot include 'Agent'/,
			"the launcher needs the Agent tool, so the whitelist must not carry it either",
		);
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode-writer", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, tools: ["agent"] }),
			/cannot include 'Agent'/,
			"the Agent refusal is case-insensitive (P1-3)",
		);
	});

	it("drops wildcarded passthrough tool names instead of carrying the star (P2-1)", () => {
		const h = launchHarness();
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "t", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, tools: ["Bash*"] }),
			/maps to no ZCode tools/,
			"a wildcarded name maps to nothing, so the whitelist fails closed like any other all-unmapped list",
		);
	});
});

describe("contextWindow launch option", () => {
	it("writes the context-window provider rule into the temporary provider config", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.4:high", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, override, contextWindow: 100_000, userAgentsDir: h.userAgentsDir });
		const configFile = launch.environment.values?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? "";
		const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as { config?: { modelConfigRules?: { providerModelRules?: Array<{ providerId?: string; modelId?: string; config?: { properties?: Record<string, unknown> } }> } } };
		assert.deepEqual(config.config?.modelConfigRules?.providerModelRules, [
			{ providerId: "account:env", modelId: "GLM-5.4", config: { properties: { contextWindow: 100_000 } } },
		]);
	});

	it("fails the launch when contextWindow is given without a pinned model (P1-2)", () => {
		const h = launchHarness();
		assert.throws(
			() => resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir, contextWindow: 100_000 }),
			/contextWindow needs a pinned ZCode model/,
			"the overlay has nowhere to ride without a selection, so the launch fails instead of silently dropping it",
		);
	});

	it("writes the context-window provider rule for a resumed session too", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.4:low", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		// A resumed session keeps its saved model, but ZCode derives the compaction
		// threshold from the RUNTIME model's properties, so the overlay applies. Real log
		// evidence (2026-12-15): resumed session + contextWindow 26000 →
		// compact.auto.started {"contextWindow":26000,"effectiveContextWindow":5000}.
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, override, resumeSessionId: CHILD_SESSION, contextWindow: 100_000, userAgentsDir: h.userAgentsDir });
		const configFile = launch.environment.values?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? "";
		const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as { config?: { modelConfigRules?: { providerModelRules?: Array<{ providerId?: string; modelId?: string; config?: { properties?: Record<string, unknown> } }> } } };
		assert.deepEqual(config.config?.modelConfigRules?.providerModelRules, [
			{ providerId: "account:env", modelId: "GLM-5.4", config: { properties: { contextWindow: 100_000 } } },
		]);
		assert.ok(launch.args.join(" ").includes(`--resume ${CHILD_SESSION}`), "the launch is still a resume");
	});

	it("leaves the provider model rules empty when contextWindow is not given", () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.4:high", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, override, userAgentsDir: h.userAgentsDir });
		const configFile = launch.environment.values?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? "";
		const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as { config?: { modelConfigRules?: { providerModelRules?: unknown[] } } };
		assert.deepEqual(config.config?.modelConfigRules?.providerModelRules, []);
	});
});

describe("end-to-end launch against the fake zcode (driver)", () => {
	it("runs the fake CLI, returns the child report, and cleans the temp config", async () => {
		const h = launchHarness();
		const override = resolveZCodeOverride({ model: "GLM-5.3-Flash:high", env: { ZCODE_PROVIDER_ID: "account:env" } })!;
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "<System instructions>\nBe nice.\n\n<Task>\nDo the thing", asyncDir: h.dir, stepIndex: 0, override, userAgentsDir: h.userAgentsDir });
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
		const launch = resolveZCodeLaunch({ inheritProjectContext: false, adapter: "zcode", command: h.command, cwd: h.dir, prompt: "x", asyncDir: h.dir, stepIndex: 0, userAgentsDir: h.userAgentsDir });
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
