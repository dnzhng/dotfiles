import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..", "..");
const scriptSrc = join(repo, "private", "ai", "shared", "pi", "apply-models.sh");

const roots: string[] = [];
const env = {
	HOME: process.env.HOME,
	DOTFILES_DIR: process.env.DOTFILES_DIR,
	PATH: process.env.PATH,
	XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
};

interface Scope {
	provider: string;
	id: string;
	thinkingLevel?: string;
}

function scoped(...refs: string[]): Scope[] {
	return refs.map((ref) => {
		const slash = ref.indexOf("/");
		const provider = ref.slice(0, slash);
		const rest = ref.slice(slash + 1);
		const colon = rest.lastIndexOf(":");
		if (colon === -1) return { provider, id: rest };
		return { provider, id: rest.slice(0, colon), thinkingLevel: rest.slice(colon + 1) };
	});
}

function refs(scope: readonly Scope[]): string[] {
	return scope.map(({ provider, id, thinkingLevel }) =>
		thinkingLevel ? `${provider}/${id}:${thinkingLevel}` : `${provider}/${id}`,
	);
}

function live(context: { scopedModels: readonly { model: Scope; thinkingLevel?: string }[] }): string[] {
	return refs(
		context.scopedModels.map(({ model, thinkingLevel }) => ({
			...model,
			thinkingLevel: thinkingLevel ?? model.thinkingLevel,
		})),
	);
}

function fixture(
	saved: string[],
	settings: Record<string, unknown> | null = { enabledModels: saved },
	updaterExitCode = 0,
) {
	const root = mkdtempSync(join(tmpdir(), "enabled-models-test-"));
	roots.push(root);
	const home = join(root, "home");
	const dotfiles = join(root, "dotfiles");
	const piDir = join(dotfiles, "private", "ai", "shared", "pi");
	const bin = join(root, "bin");
	const updaterLog = join(root, "update-pi-config.log");
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	mkdirSync(bin, { recursive: true });
	mkdirSync(join(dotfiles, ".git"), { recursive: true });
	mkdirSync(piDir, { recursive: true });
	cpSync(scriptSrc, join(piDir, "apply-models.sh"));
	writeFileSync(join(piDir, "models.json"), JSON.stringify({ enabledModels: saved }, null, 2));
	if (settings) writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify(settings, null, 2));
	const updater = join(bin, "update-pi-config");
	writeFileSync(updater, `#!/bin/sh\nprintf '%s\\n' attempt >> "${updaterLog}"\nexit ${updaterExitCode}\n`);
	chmodSync(updater, 0o755);
	process.env.HOME = home;
	process.env.DOTFILES_DIR = dotfiles;
	process.env.PATH = `${bin}:${env.PATH ?? ""}`;
	process.env.XDG_CACHE_HOME = join(root, "cache");
	return {
		overlay: () => JSON.parse(readFileSync(join(piDir, "models.json"), "utf8")).enabledModels as string[],
		rawOverlay: () => readFileSync(join(piDir, "models.json"), "utf8"),
		writeOverlay: (saved: string[]) =>
			writeFileSync(join(piDir, "models.json"), JSON.stringify({ enabledModels: saved }, null, 2)),
		settings: () => JSON.parse(readFileSync(join(home, ".pi", "agent", "settings.json"), "utf8")) as Record<string, unknown>,
		rawSettings: () => readFileSync(join(home, ".pi", "agent", "settings.json"), "utf8"),
		writeCatalog: (models: Record<string, string[]>) => {
			const providers = Object.fromEntries(
				Object.entries(models).map(([provider, ids]) => [provider, { models: ids.map((id) => ({ id })) }]),
			);
			writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify({ providers }));
		},
		dir: piDir,
		home,
		updaterLog,
	};
}

async function handlers(handlerOptions: {
	setModelResult?: boolean;
	setModelError?: Error;
	afterSetModel?: () => void;
	refreshError?: Error;
	afterRefresh?: () => void;
} = {}) {
	const { default: register } = await import("../extensions/enabled-models.ts?fresh=" + Math.random());
	const fires: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const notices: string[] = [];
	const modelChanges: string[] = [];
	const thinkingChanges: string[] = [];
	let refreshCalls = 0;
	register({
		on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
			fires[name] = fn;
		},
		setModel: async (model: Scope) => {
			modelChanges.push(`${model.provider}/${model.id}`);
			if (handlerOptions.setModelError) throw handlerOptions.setModelError;
			handlerOptions.afterSetModel?.();
			return handlerOptions.setModelResult ?? true;
		},
		getThinkingLevel: () => "medium",
		setThinkingLevel: (level: string) => thinkingChanges.push(level),
	} as never);
	const ctx = (scope: Scope[], options: {
		available?: Scope[];
		allModels?: Scope[];
		snapshot?: boolean;
		model?: Scope;
		branch?: { type: string }[];
		thinkingLevel?: string | (() => string);
	} = {}) => {
		const entries = scope.map((model) => ({ model, thinkingLevel: model.thinkingLevel }));
		const available = options.available ?? AVAILABLE;
		const allModels = options.allModels ?? options.available ?? AVAILABLE;
		return {
			get scopedModels() {
				return options.snapshot ? entries.map((entry) => ({ ...entry })) : entries;
			},
			modelRegistry: {
				getAvailable: () => available,
				getAll: () => allModels,
				refresh: async () => {
					refreshCalls += 1;
					handlerOptions.afterRefresh?.();
					if (handlerOptions.refreshError) throw handlerOptions.refreshError;
				},
			},
			model: options.model,
			get thinkingLevel() {
				return typeof options.thinkingLevel === "function" ? options.thinkingLevel() : options.thinkingLevel;
			},
			sessionManager: { getBranch: () => options.branch ?? [] },
			ui: { notify: (message: string) => notices.push(message) },
		};
	};
	return { fires, notices, modelChanges, thinkingChanges, ctx, get refreshCalls() { return refreshCalls; } };
}

const SAVED = ["open-weights/deepseek-v4p1-flash-priority:high", "vertex-proxy/gemini-3.8-flash:high"];
const WIDE = ["a/one:high", "b/two", "c/three:high"];
const KIMI = "open-weights/kimi-k3-priority";
const FIREWORKS = "open-weights/accounts/fireworks/models/deepseek-v4p1-flash-1017";
const AVAILABLE = scoped(...SAVED, ...WIDE, KIMI, FIREWORKS);

afterAll(() => {
	process.env.HOME = env.HOME;
	process.env.DOTFILES_DIR = env.DOTFILES_DIR;
	process.env.PATH = env.PATH;
	process.env.XDG_CACHE_HOME = env.XDG_CACHE_HOME;
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("enabled-models", () => {
	test("resolves versions, variants, build numbers, and default promotion from registry IDs", () => {
		const saved = [
			"p/gpt-6.9-sol:high",
			"p/glm-5.3-flash-priority:low",
			"q/accounts/fireworks/models/deepseek-v4p1-flash-1017:high",
			"r/claude-opus-5-5@default:high",
		];
		const f = fixture(saved, {
			enabledModels: saved,
			defaultProvider: "p",
			defaultModel: "gpt-6.9-sol",
		});
		const available = [
			"p/gpt-6.8-sol", "p/gpt-6.10-sol",
			"p/glm-5.4-flash-priority", "p/glm-5.9",
			"q/accounts/fireworks/models/deepseek-v4p1-flash-1214",
			"r/claude-opus-6-0@default",
		];
		const output = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8",
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify(available),
		});
		expect(JSON.parse(output)).toEqual({
			enabledModels: [
				"p/gpt-6.10-sol:high",
				"p/glm-5.4-flash-priority:low",
				"q/accounts/fireworks/models/deepseek-v4p1-flash-1214:high",
				"r/claude-opus-6-0@default:high",
			],
			sourceAnchors: {
				"p/gpt-6.10-sol": ["p/gpt-6.9-sol:high"],
				"p/glm-5.4-flash-priority": ["p/glm-5.3-flash-priority:low"],
				"q/accounts/fireworks/models/deepseek-v4p1-flash-1214": ["q/accounts/fireworks/models/deepseek-v4p1-flash-1017:high"],
				"r/claude-opus-6-0@default": ["r/claude-opus-5-5@default:high"],
			},
			previousDefault: "p/gpt-6.9-sol",
			upgradedDefault: "p/gpt-6.10-sol",
		});
		expect(f.settings().enabledModels).toEqual(JSON.parse(output).enabledModels);
		expect(f.settings().defaultModel).toBe("gpt-6.10-sol");
	});

	test("standalone restore resolves Astra and DeepSeek without rewriting the overlay", () => {
		const saved = [
			"instacart-openai/gpt-6.2-astra:high",
			"open-weights/accounts/fireworks/models/deepseek-v4p1-flash-1017:high",
		];
		const f = fixture(saved, { enabledModels: [] });
		const overlayBefore = f.rawOverlay();
		f.writeCatalog({
			"instacart-openai": ["gpt-6.2-astra", "gpt-6.3-astra"],
			"open-weights": [
				"accounts/fireworks/models/deepseek-v4p1-flash-1017",
				"accounts/fireworks/models/deepseek-v4p1-flash-1214",
			],
		});
		execFileSync("bash", [join(f.dir, "apply-models.sh")], { env: { ...process.env, HOME: f.home } });
		expect(f.settings().enabledModels).toEqual([
			"instacart-openai/gpt-6.3-astra:high",
			"open-weights/accounts/fireworks/models/deepseek-v4p1-flash-1214:high",
		]);
		expect(f.rawOverlay()).toBe(overlayBefore);
	});

	test("removes only exact anchors mapped to a removed live model", () => {
		const saved = ["p/gpt-6.2-astra:high", "p/gpt-6.3-astra:high"];
		const f = fixture(saved);
		const startup = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8",
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify(["p/gpt-6.2-astra"]),
		});
		const mapping = JSON.parse(startup).sourceAnchors;
		expect(mapping).toEqual({
			"p/gpt-6.2-astra": ["p/gpt-6.2-astra:high"],
			"p/gpt-6.3-astra": ["p/gpt-6.3-astra:high"],
		});
		f.writeOverlay([...saved, "p/gpt-6.4-astra:high"]);
		execFileSync("bash", [join(f.dir, "apply-models.sh"), "--save"], {
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify({
				start: ["p/gpt-6.2-astra:high"],
				current: [],
				available: ["p/gpt-6.4-astra"],
				sourceAnchors: mapping,
			}),
		});
		expect(f.overlay()).toEqual(["p/gpt-6.3-astra:high", "p/gpt-6.4-astra:high"]);
	});

	test("removes all anchors that converged at startup despite a later catalog change", () => {
		const saved = ["p/gpt-6.2-astra:high", "p/gpt-6.3-astra:high"];
		const f = fixture(saved);
		const startup = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8",
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify(["p/gpt-6.3-astra"]),
		});
		const mapping = JSON.parse(startup).sourceAnchors;
		expect(mapping).toEqual({
			"p/gpt-6.3-astra": ["p/gpt-6.2-astra:high", "p/gpt-6.3-astra:high"],
		});
		execFileSync("bash", [join(f.dir, "apply-models.sh"), "--save"], {
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify({
				start: ["p/gpt-6.3-astra:high"],
				current: [],
				available: ["p/gpt-6.4-astra"],
				sourceAnchors: mapping,
			}),
		});
		expect(f.overlay()).toEqual([]);
	});

	test("future families resolve, can be removed, and older catalog entries never downgrade", () => {
		const f = fixture(["p/orbit-2.0:low"]);
		const available = ["p/orbit-1.9", "p/orbit-2.1"];
		const output = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8", env: { ...process.env, HOME: f.home }, input: JSON.stringify(available),
		});
		expect(JSON.parse(output).enabledModels).toEqual(["p/orbit-2.1:low"]);
		execFileSync("bash", [join(f.dir, "apply-models.sh"), "--save"], {
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify({ start: ["p/orbit-2.1:low"], current: [], available }),
		});
		expect(f.overlay()).toEqual([]);

		f.writeOverlay(["p/orbit-2.1:low"]);
		const olderOnly = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8", env: { ...process.env, HOME: f.home }, input: JSON.stringify(["p/orbit-1.9"]),
		});
		expect(JSON.parse(olderOnly).enabledModels).toEqual(["p/orbit-2.1:low"]);
		expect(f.settings().enabledModels).toEqual(["p/orbit-2.1:low"]);
	});

	test("preflight snapshots the original default without writing settings", () => {
		const saved = ["p/sol-6.1:high"];
		const f = fixture(saved, {
			enabledModels: WIDE,
			defaultProvider: "p",
			defaultModel: "sol-6.1",
		});
		const before = f.rawSettings();
		const output = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8",
			env: { ...process.env, HOME: f.home, XDG_CACHE_HOME: join(f.home, "cache") },
			input: JSON.stringify({ available: ["p/sol-6.2"], catalog: [] }),
		});
		expect(JSON.parse(output)).toEqual({ needsRefresh: true, originalDefault: "p/sol-6.1" });
		expect(f.rawSettings()).toBe(before);
	});

	test("atomically claims the catalog cooldown across concurrent preflights", async () => {
		const f = fixture(["p/orbit-1.0"]);
		const input = JSON.stringify({ available: ["p/orbit-1.0"], catalog: [] });
		const runPreflight = async () => {
			const child = Bun.spawn(["bash", join(f.dir, "apply-models.sh"), "--resolve"], {
				env: { ...process.env, HOME: f.home, XDG_CACHE_HOME: join(f.home, "cache") },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			child.stdin.write(input);
			child.stdin.end();
			const [exitCode, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
			expect(exitCode).toBe(0);
			return JSON.parse(output) as { needsRefresh?: boolean };
		};
		const results = await Promise.all([runPreflight(), runPreflight()]);
		expect(results.filter((result) => result.needsRefresh).length).toBe(1);
	});

	test("saves with registry IDs even when the local catalog is malformed", () => {
		const f = fixture(["p/orbit-1.0"]);
		writeFileSync(join(f.home, ".pi", "agent", "models.json"), "not-json");
		execFileSync("bash", [join(f.dir, "apply-models.sh"), "--save"], {
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify({
				start: ["p/orbit-1.0"],
				current: ["p/orbit-1.0", "p/kite-1.0"],
				available: ["p/orbit-1.0", "p/kite-1.0"],
			}),
		});
		expect(f.overlay()).toEqual(["p/orbit-1.0", "p/kite-1.0"]);
		expect(f.settings().enabledModels).toEqual(["p/orbit-1.0", "p/kite-1.0"]);
	});

	test("keeps path numbers, model sizes, quantization, context and variants distinct", () => {
		const ref = "p/accounts/27/model-v1-NVFP4-8-128k-70B";
		const f = fixture([ref]);
		const output = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8",
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify([
				"p/accounts/27/model-v2-NVFP4-8-128k-70B",
				"p/accounts/27/model-v3-NVFP8-8-128k-70B",
				"p/accounts/70/model-v9-NVFP4-8-128k-70B",
				"p/accounts/27/model-v4-NVFP4-8-128k-27B",
			]),
		});
		expect(JSON.parse(output).enabledModels).toEqual(["p/accounts/27/model-v2-NVFP4-8-128k-70B"]);
	});

	test("matches integer model versions with family suffixes and separates v-prefixed IDs", () => {
		const f = fixture(["p/gpt-5-mini", "p/model-v1", "p/other_1"]);
		const output = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8",
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify(["p/gpt-5.4-mini", "p/gpt-5.7-long", "p/model-v1", "p/model-2", "p/other-2"]),
		});
		expect(JSON.parse(output).enabledModels).toEqual(["p/gpt-5.4-mini", "p/model-v1", "p/other_1"]);
	});

	test("keeps providers and NVFP4/8 quantization tokens isolated", () => {
		const f = fixture(["p/orbit-1.0", "p/quant/model-v1-NVFP4/8", "p/quant/model-v1-NVFP4-8"]);
		const output = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8",
			env: { ...process.env, HOME: f.home },
			input: JSON.stringify([
				"p/orbit-1.0", "q/orbit-9.0",
				"p/quant/model-v2-NVFP4/8", "p/quant/model-v2-NVFP4-8",
				"p/quant/model-v3-NVFP8/8", "p/quant/model-v3-NVFP8-8",
			]),
		});
		expect(JSON.parse(output).enabledModels).toEqual([
			"p/orbit-1.0", "p/quant/model-v1-NVFP4/8", "p/quant/model-v2-NVFP4-8",
		]);
	});

	test("deduplicates anchors that converge on one available model", () => {
		const f = fixture(["p/orbit-1.0:high", "p/orbit-2.0:low"]);
		const output = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8", env: { ...process.env, HOME: f.home }, input: JSON.stringify(["p/orbit-3.0"]),
		});
		expect(JSON.parse(output).enabledModels).toEqual(["p/orbit-3.0:high"]);
	});

	test("does not upgrade defaults outside the selected families", () => {
		const f = fixture(["p/selected-1.0"], {
			enabledModels: ["p/selected-1.0"], defaultProvider: "p", defaultModel: "manual-1.0",
		});
		const output = execFileSync("bash", [join(f.dir, "apply-models.sh"), "--resolve"], {
			encoding: "utf8", env: { ...process.env, HOME: f.home },
			input: JSON.stringify(["p/selected-2.0", "p/manual-9.0"]),
		});
		expect(JSON.parse(output)).toEqual({
			enabledModels: ["p/selected-2.0"],
			sourceAnchors: { "p/selected-2.0": ["p/selected-1.0"] },
			previousDefault: null,
			upgradedDefault: null,
		});
		expect(f.settings().defaultModel).toBe("manual-1.0");
	});

	test("recovers a missing scoped ID and re-narrows settings after Gohan widens them", async () => {
		const saved = ["p/orbit-1.0:high"];
		const f = fixture(saved, { enabledModels: WIDE });
		const available = scoped(...WIDE);
		const allModels = scoped(...WIDE);
		const recovery = await handlers({
			afterRefresh: () => {
				available.push(scoped("p/orbit-1.0")[0]!);
				allModels.push(scoped("p/orbit-1.0")[0]!);
				writeFileSync(join(f.home, ".pi", "agent", "settings.json"), JSON.stringify({ enabledModels: WIDE, unrelated: true }));
			},
		});
		const c = recovery.ctx(scoped(...WIDE), { available, allModels });
		await recovery.fires.session_start!({ reason: "startup" }, c);
		expect(readFileSync(f.updaterLog, "utf8")).toBe("attempt\n");
		expect(recovery.refreshCalls).toBe(1);
		expect(f.settings().enabledModels).toEqual(saved);
		expect(f.settings().unrelated).toBe(true);
		expect(live(c)).toEqual(saved);
	});

	test("uses the pre-recovery default as previousDefault after refresh advances it again", async () => {
		const saved = ["p/sol-6.1:high", "p/orbit-1.0"];
		const f = fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "sol-6.1" });
		const available = scoped("p/sol-6.1", "p/sol-6.2");
		const allModels = [...available];
		const { fires, modelChanges, ctx } = await handlers({
			afterRefresh: () => {
				const refreshed = scoped("p/sol-6.3", "p/orbit-1.0");
				available.push(...refreshed);
				allModels.push(...refreshed);
			},
		});
		await fires.session_start!({ reason: "startup" }, ctx(scoped("p/sol-6.1"), {
			available, allModels, model: scoped("p/sol-6.1")[0],
		}));
		expect(modelChanges).toEqual(["p/sol-6.3"]);
		expect(f.settings().defaultModel).toBe("sol-6.3");
	});

	test("keeps an unrelated updater-selected default instead of replaying the preflight promotion", async () => {
		const saved = ["p/sol-6.1:high", "p/orbit-1.0"];
		const f = fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "sol-6.1" });
		const available = scoped("p/sol-6.1");
		const allModels = [...available];
		const { fires, modelChanges, ctx } = await handlers({
			afterRefresh: () => {
				const refreshed = scoped("p/sol-6.2", "p/orbit-1.0");
				available.push(...refreshed);
				allModels.push(...refreshed);
				writeFileSync(join(f.home, ".pi", "agent", "settings.json"), JSON.stringify({
					enabledModels: WIDE,
					defaultProvider: "p",
					defaultModel: "manual-model",
				}));
			},
		});
		await fires.session_start!({ reason: "startup" }, ctx(scoped("p/sol-6.1"), {
			available, allModels, model: scoped("p/sol-6.1")[0],
		}));
		expect(modelChanges).toEqual([]);
		expect(f.settings().defaultModel).toBe("manual-model");
		expect(f.settings().enabledModels).toEqual(["p/sol-6.2:high", "p/orbit-1.0"]);
	});

	test("does not run catalog recovery when the model is already present", async () => {
		const saved = ["p/orbit-1.0:high"];
		const f = fixture(saved);
		const { fires, ctx, refreshCalls } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...saved), {
			available: scoped("p/orbit-1.0"), allModels: scoped("p/orbit-1.0"),
		}));
		expect(existsSync(f.updaterLog)).toBe(false);
		expect(refreshCalls).toBe(0);
	});

	test("auth-only absence does not run catalog recovery", async () => {
		const f = fixture(["p/orbit-1.0"]);
		const { fires, ctx, refreshCalls } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...WIDE), {
			available: scoped(...WIDE), allModels: scoped(...WIDE, "p/orbit-1.0"),
		}));
		expect(existsSync(f.updaterLog)).toBe(false);
		expect(refreshCalls).toBe(0);
	});

	test("failed recovery falls back safely and is cooled down across launches", async () => {
		const f = fixture(["p/orbit-1.0:high"], { enabledModels: WIDE }, 1);
		const first = await handlers({
			refreshError: new Error("catalog refresh failed"),
			afterRefresh: () => writeFileSync(
				join(f.home, ".pi", "agent", "settings.json"),
				JSON.stringify({ enabledModels: WIDE, unrelated: true }),
			),
		});
		const firstContext = first.ctx(scoped(...WIDE), { available: scoped(...WIDE), allModels: scoped(...WIDE) });
		await first.fires.session_start!({ reason: "startup" }, firstContext);
		expect(live(firstContext)).toEqual(WIDE);
		expect(first.notices[0]).toContain("restart pi");
		expect(first.refreshCalls).toBe(1);
		expect(f.settings().enabledModels).toEqual(["p/orbit-1.0:high"]);
		expect(f.settings().unrelated).toBe(true);

		const second = await handlers();
		const secondContext = second.ctx(scoped(...WIDE), { available: scoped(...WIDE), allModels: scoped(...WIDE) });
		await second.fires.session_start!({ reason: "reload" }, secondContext);
		expect(readFileSync(f.updaterLog, "utf8")).toBe("attempt\n");
		expect(second.refreshCalls).toBe(0);
		expect(live(secondContext)).toEqual(WIDE);
	});

	test("explicit --models skips catalog recovery", async () => {
		const f = fixture(["p/orbit-1.0:high"]);
		const { fires, ctx, refreshCalls } = await handlers();
		process.argv.push("--models");
		try {
			await fires.session_start!({ reason: "startup" }, ctx(scoped(...WIDE), {
				available: scoped(...WIDE), allModels: scoped(...WIDE),
			}));
		} finally {
			process.argv.splice(process.argv.lastIndexOf("--models"), 1);
		}
		expect(existsSync(f.updaterLog)).toBe(false);
		expect(refreshCalls).toBe(0);
	});

	test("fresh startup restores raw explicit thinking after the model changes", async () => {
		const saved = ["p/gpt-6.2-sol:low"];
		const f = fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "gpt-6.2-sol" });
		let thinking = "off";
		const { fires, modelChanges, thinkingChanges, ctx } = await handlers({ afterSetModel: () => { thinking = "medium"; } });
		const c = ctx(scoped(...saved), {
			available: scoped("p/gpt-6.2-sol", "p/gpt-6.3-sol"),
			model: scoped("p/gpt-6.2-sol")[0],
			thinkingLevel: () => thinking,
		});
		process.argv.push("--thinking", "high");
		try {
			await fires.session_start!({ reason: "startup" }, c);
		} finally {
			process.argv.splice(process.argv.lastIndexOf("--thinking"), 2);
		}
		expect(modelChanges).toEqual(["p/gpt-6.3-sol"]);
		expect(thinkingChanges).toEqual(["high"]);
		expect(f.settings().defaultModel).toBe("gpt-6.3-sol");
	});

	test("switches from the first pre-restore scoped model when the saved default disappeared", async () => {
		const saved = ["p/sol-6.2:high"];
		fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "sol-6.2" });
		const { fires, modelChanges, ctx } = await handlers();
		const astra = scoped("p/astra-6.3")[0]!;
		await fires.session_start!({ reason: "startup" }, ctx([astra], {
			available: scoped("p/unscoped-model", "p/astra-6.3", "p/sol-6.3"),
			model: astra,
		}));
		expect(modelChanges).toEqual(["p/sol-6.3"]);
	});

	test("uses pre-restore scope membership when default remains in the registry", async () => {
		const saved = ["p/sol-6.1:high"];
		fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "sol-6.1" });
		const astra = scoped("p/astra-6.3")[0]!;
		const { fires, modelChanges, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx([astra], {
			available: scoped("p/unscoped", "p/astra-6.3", "p/sol-6.1", "p/sol-6.2"),
			model: astra,
		}));
		expect(modelChanges).toEqual(["p/sol-6.2"]);
	});

	test("does not switch for a same-ID thinking-level-only difference", async () => {
		const saved = ["p/gpt-6.3-sol:high"];
		fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "gpt-6.3-sol" });
		const { fires, modelChanges, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...saved), {
			available: scoped("p/gpt-6.3-sol"), model: scoped("p/gpt-6.3-sol")[0],
		}));
		expect(modelChanges).toEqual([]);
	});

	test("uses scoped thinking level when no explicit --thinking was supplied", async () => {
		const saved = ["p/gpt-6.2-sol:low"];
		fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "gpt-6.2-sol" });
		const { fires, modelChanges, thinkingChanges, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...saved), {
			available: scoped("p/gpt-6.2-sol", "p/gpt-6.3-sol"),
			model: scoped("p/gpt-6.2-sol")[0],
		}));
		expect(modelChanges).toEqual(["p/gpt-6.3-sol"]);
		expect(thinkingChanges).toEqual(["low"]);
	});

	test("does not replace an unrelated active model when a scoped default advances", async () => {
		const saved = ["p/gpt-6.2-sol:high"];
		fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "gpt-6.2-sol" });
		const { fires, modelChanges, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...saved), {
			available: scoped("p/gpt-6.2-sol", "p/gpt-6.3-sol", "p/manual-model"),
			model: scoped("p/manual-model")[0],
		}));
		expect(modelChanges).toEqual([]);
	});

	test("warns when Pi rejects or throws while activating an upgraded default", async () => {
		for (const options of [{ setModelResult: false }, { setModelError: new Error("offline") }]) {
			const saved = ["p/gpt-6.2-sol:high"];
			fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "gpt-6.2-sol" });
			const { fires, notices, ctx } = await handlers(options);
			await fires.session_start!({ reason: "startup" }, ctx(scoped(...saved), {
				available: scoped("p/gpt-6.2-sol", "p/gpt-6.3-sol"),
				model: scoped("p/gpt-6.2-sol")[0],
			}));
			expect(notices.some((notice) => notice.includes("could not activate upgraded default"))).toBe(true);
		}
	});

	test("subsequent startup does not set the already advanced default again", async () => {
		const saved = ["p/gpt-6.2-sol:high"];
		fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "gpt-6.2-sol" });
		const options = {
			available: scoped("p/gpt-6.2-sol", "p/gpt-6.3-sol"),
			model: scoped("p/gpt-6.2-sol")[0],
		};
		const first = await handlers();
		await first.fires.session_start!({ reason: "startup" }, first.ctx(scoped(...saved), options));
		const second = await handlers();
		await second.fires.session_start!({ reason: "startup" }, second.ctx(scoped(...saved), { ...options, model: scoped("p/gpt-6.3-sol")[0] }));
		expect(second.modelChanges).toEqual([]);
	});

	test("message history prevents startup model changes", async () => {
		const saved = ["p/gpt-6.2-sol:high"];
		fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "gpt-6.2-sol" });
		const { fires, modelChanges, ctx } = await handlers();
		const c = ctx(scoped(...saved), {
			available: scoped("p/gpt-6.2-sol", "p/gpt-6.3-sol"),
			model: scoped("p/gpt-6.2-sol")[0],
			branch: [{ type: "message" }],
		});
		await fires.session_start!({ reason: "startup" }, c);
		expect(modelChanges).toEqual([]);
	});

	test("reload, resume, fork, and explicit --model advance settings without switching history", async () => {
		for (const reason of ["reload", "resume", "fork", "model"] as const) {
			const saved = ["p/gpt-6.2-sol:high"];
			const f = fixture(saved, { enabledModels: saved, defaultProvider: "p", defaultModel: "gpt-6.2-sol" });
			const { fires, modelChanges, ctx } = await handlers();
			const c = ctx(scoped(...saved), {
				available: scoped("p/gpt-6.2-sol", "p/gpt-6.3-sol"),
				model: scoped("p/gpt-6.2-sol")[0],
			});
			if (reason === "model") process.argv.push("--model", "p/gpt-6.2-sol");
			try {
				await fires.session_start!({ reason: reason === "model" ? "startup" : reason }, c);
			} finally {
				if (reason === "model") process.argv.splice(process.argv.lastIndexOf("--model"), 2);
			}
			expect(modelChanges).toEqual([]);
			expect(f.settings().defaultModel).toBe("gpt-6.3-sol");
		}
	});

	test("restores the saved scope into the running session", async () => {
		const f = fixture(SAVED, { enabledModels: WIDE });
		const { fires, notices, ctx } = await handlers();
		const c = ctx(scoped(...WIDE));
		await fires.session_start!({ reason: "startup" }, c);
		expect(f.settings().enabledModels).toEqual(SAVED);
		expect(live(c)).toEqual(SAVED);
		expect(notices).toEqual(["Scoped models restored from the dotfiles list"]);
	});

	test("does not write when the scope already matches", async () => {
		const f = fixture(SAVED);
		const before = f.rawSettings();
		const { fires, notices, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...SAVED)));
		expect(f.rawSettings()).toBe(before);
		expect(notices).toEqual([]);
	});

	test("leaves everything alone when the overlay is missing", async () => {
		const f = fixture(SAVED, { enabledModels: WIDE });
		rmSync(join(process.env.DOTFILES_DIR!, "private", "ai", "shared", "pi", "models.json"));
		const { fires, notices, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...WIDE)));
		expect(f.settings().enabledModels).toEqual(WIDE);
		expect(notices).toEqual([]);
	});

	test("an unchanged scope is not captured", async () => {
		const f = fixture(SAVED);
		const before = f.rawOverlay();
		const { fires, ctx } = await handlers();
		const c = ctx(scoped(...SAVED));
		await fires.session_start!({ reason: "startup" }, c);
		fires.session_shutdown!({ reason: "quit" }, c);
		expect(f.rawOverlay()).toBe(before);
	});

	test("a session-only scope change is captured", async () => {
		const f = fixture(SAVED);
		const { fires, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...SAVED)));
		fires.session_shutdown!({ reason: "quit" }, ctx(scoped(...WIDE)));
		expect(f.overlay()).toEqual(WIDE);
	});

	test("saves the delta, not an externally rewritten settings.json", async () => {
		const f = fixture(SAVED);
		const { fires, ctx } = await handlers();
		const c = ctx(scoped(...SAVED));
		await fires.session_start!({ reason: "startup" }, c);
		const session = scoped("open-weights/deepseek-v4p1-flash-priority:high", KIMI);
		writeFileSync(join(process.env.HOME!, ".pi", "agent", "settings.json"), JSON.stringify({ enabledModels: WIDE }));
		fires.session_shutdown!({ reason: "quit" }, ctx(session));
		expect(f.overlay()).toEqual(["open-weights/deepseek-v4p1-flash-priority:high", KIMI]);
	});

	test("keeps thinking levels when pi's bare-id scope edit removes them", async () => {
		const f = fixture(SAVED);
		const { fires, ctx } = await handlers();
		const bare = scoped("open-weights/deepseek-v4p1-flash-priority", "vertex-proxy/gemini-3.8-flash");
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...SAVED)));
		fires.session_shutdown!({ reason: "quit" }, ctx([...bare, ...scoped(KIMI)]));
		expect(f.overlay()).toEqual([...SAVED, KIMI]);
	});

	test("keeps entries this machine cannot resolve", async () => {
		const f = fixture([...SAVED, "instacart-anthropic/claude-opus-5-5@default:high"]);
		const { fires, ctx } = await handlers();
		const c = ctx(scoped(...SAVED));
		await fires.session_start!({ reason: "startup" }, c);
		await fires.session_shutdown!({ reason: "quit" }, ctx(scoped(SAVED[0]!)));
		expect(f.overlay()).toEqual([SAVED[0]!, "instacart-anthropic/claude-opus-5-5@default:high"]);
	});

	test("accepts model ids containing slashes", async () => {
		const f = fixture(SAVED);
		const { fires, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...SAVED)));
		fires.session_shutdown!({ reason: "quit" }, ctx(scoped(...SAVED, FIREWORKS)));
		expect(f.overlay()).toEqual([...SAVED, FIREWORKS]);
	});

	test("restores a scope containing a slash model id", async () => {
		const f = fixture([...SAVED, FIREWORKS], { enabledModels: WIDE });
		const { fires, notices, ctx } = await handlers();
		const c = ctx(scoped(...WIDE));
		await fires.session_start!({ reason: "startup" }, c);
		expect(f.settings().enabledModels).toEqual([...SAVED, FIREWORKS]);
		expect(live(c)).toEqual([...SAVED, FIREWORKS]);
		expect(notices.some((notice) => notice.includes("failed"))).toBe(false);
	});

	test("a session restored live saves later scope changes", async () => {
		const f = fixture(SAVED, { enabledModels: WIDE });
		const { fires, ctx } = await handlers();
		const c = ctx(scoped(...WIDE));
		await fires.session_start!({ reason: "startup" }, c);
		expect(live(c)).toEqual(SAVED);

		fires.session_shutdown!({ reason: "quit" }, ctx(scoped(...SAVED, KIMI)));
		expect(f.overlay()).toEqual([...SAVED, KIMI]);
	});

	test("reload applies an edited overlay without restarting", async () => {
		const f = fixture(SAVED);
		const { fires, notices, ctx } = await handlers();
		const c = ctx(scoped(...SAVED));
		await fires.session_start!({ reason: "startup" }, c);
		expect(notices).toEqual([]);

		f.writeOverlay([...SAVED, KIMI]);
		fires.session_shutdown!({ reason: "reload" }, c);
		await fires.session_start!({ reason: "reload" }, c);
		expect(live(c)).toEqual([...SAVED, KIMI]);
		expect(f.overlay()).toEqual([...SAVED, KIMI]);
		expect(notices).toEqual(["Scoped models restored from the dotfiles list"]);
	});

	test("a level-only difference is not a scope change", async () => {
		const f = fixture(SAVED);
		const { fires, notices, ctx } = await handlers();
		const bare = scoped("open-weights/deepseek-v4p1-flash-priority", "vertex-proxy/gemini-3.8-flash");
		const c = ctx(bare);
		await fires.session_start!({ reason: "startup" }, c);
		expect(live(c)).toEqual(refs(bare));
		expect(notices).toEqual([]);
	});

	test("an explicit --models flag keeps the CLI scope", async () => {
		const f = fixture(SAVED, { enabledModels: WIDE });
		process.argv.push("--models");
		try {
			const { fires, notices, ctx } = await handlers();
			const c = ctx(scoped(...WIDE));
			await fires.session_start!({ reason: "startup" }, c);
			expect(live(c)).toEqual(WIDE);
			expect(notices[0]).toContain("restart pi");
			expect(f.settings().enabledModels).toEqual(SAVED);
		} finally {
			process.argv.splice(process.argv.lastIndexOf("--models"), 1);
		}
	});

	test("a scope that cannot be adopted keeps the restart notice and blocks saving", async () => {
		const f = fixture(SAVED, { enabledModels: WIDE });
		const before = f.rawOverlay();
		const { fires, notices, ctx } = await handlers();
		const c = ctx(scoped(...WIDE), { snapshot: true });
		await fires.session_start!({ reason: "startup" }, c);
		expect(live(c)).toEqual(WIDE);
		expect(notices[0]).toContain("restart pi");

		fires.session_shutdown!({ reason: "quit" }, ctx(scoped("a/one:high")));
		expect(f.rawOverlay()).toBe(before);
	});

	test("keeps an overlay model the catalogue no longer resolves", async () => {
		const f = fixture(["a/one:high", "b/two"], { enabledModels: WIDE });
		const { fires, notices, ctx } = await handlers();
		const c = ctx(scoped(...WIDE), { available: scoped("a/one", "c/three") });
		await fires.session_start!({ reason: "startup" }, c);
		expect(live(c)).toEqual(["a/one:high", "b/two"]);
		expect(notices).toEqual(["Scoped models restored from the dotfiles list"]);
	});

	test("an unresolvable overlay leaves the scope alone", async () => {
		const f = fixture(["ghost/nope:high"], { enabledModels: WIDE });
		const { fires, notices, ctx } = await handlers();
		const c = ctx(scoped(...WIDE));
		await fires.session_start!({ reason: "startup" }, c);
		expect(live(c)).toEqual(WIDE);
		expect(notices[0]).toContain("restart pi");
		expect(f.settings().enabledModels).toEqual(["ghost/nope:high"]);
	});

	test("clearing the scope saves an empty list", async () => {
		const f = fixture(SAVED);
		const { fires, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...SAVED)));
		fires.session_shutdown!({ reason: "quit" }, ctx([]));
		expect(f.overlay()).toEqual([]);
	});

	test("a saved change is in settings.json for the next session", async () => {
		const f = fixture(SAVED);
		const { fires, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...SAVED)));
		fires.session_shutdown!({ reason: "quit" }, ctx(scoped(...WIDE)));
		expect(f.settings().enabledModels).toEqual(WIDE);

		const next = await handlers();
		await next.fires.session_start!({ reason: "startup" }, next.ctx(scoped(...WIDE)));
		expect(next.notices).toEqual([]);
	});

	test("malformed settings.json is not overwritten, and the failure is surfaced", async () => {
		const f = fixture(SAVED);
		writeFileSync(join(process.env.HOME!, ".pi", "agent", "settings.json"), "{ nope");
		const { fires, notices, ctx } = await handlers();
		await fires.session_start!({ reason: "startup" }, ctx(scoped(...WIDE)));
		expect(f.rawSettings()).toBe("{ nope");
		expect(notices[0]).toContain("failed");
	});
});
