/**
 * Enabled Models — keep pi's scoped-model list (`enabledModels` in
 * ~/.pi/agent/settings.json) in sync with the private dotfiles overlay, so a
 * Gohan pi update can't widen it and edits follow you across machines. All
 * family resolution and persistence lives in apply-models.sh.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ScopedModel } from "@earendil-works/pi-coding-agent";
import { dotfilesDir } from "./dotfiles.ts";

const SCRIPT_REL = join("private", "ai", "shared", "pi", "apply-models.sh");
const LEVEL_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/;
const RESTART_NOTICE = "Scoped models restored from the dotfiles list — restart pi to apply";
const UPDATE_TIMEOUT_MS = 8_000;

interface ResolveResult {
	enabledModels: string[];
	sourceAnchors: Record<string, string[]>;
	previousDefault: string | null;
	upgradedDefault: string | null;
}

interface ResolvePreflight {
	needsRefresh: true;
	originalDefault: string | null;
}

function applyScript(): string | undefined {
	const root = dotfilesDir();
	if (!root) return undefined;
	const script = join(root, SCRIPT_REL);
	const overlay = join(dirname(script), "models.json");
	return existsSync(script) && existsSync(overlay) ? script : undefined;
}

function run(script: string, args: string[], input?: string): { out?: string; error?: string } {
	try {
		return { out: execFileSync("bash", [script, ...args], { encoding: "utf8", timeout: 10_000, input }) };
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim().split("\n").pop();
		return { error: stderr || String((error as Error).message).split("\n")[0] };
	}
}

function scopeRefs(scoped: ExtensionContext["scopedModels"]): string[] {
	return scoped.map(({ model, thinkingLevel }) =>
		thinkingLevel ? `${model.provider}/${model.id}:${thinkingLevel}` : `${model.provider}/${model.id}`,
	);
}

/** Model set ignoring thinking levels: pi's own scope edits drop them, so a
 * level-only difference is not a scope change. */
function modelKey(refs: string[]): string {
	return refs.map((ref) => ref.replace(LEVEL_SUFFIX, "").toLowerCase()).sort().join(",");
}

function resolveScope(
	refs: string[],
	available: readonly ScopedModel["model"][],
	current: readonly ScopedModel[],
): ScopedModel[] {
	const byRef = new Map<string, ScopedModel["model"]>();
	for (const scoped of current) byRef.set(`${scoped.model.provider}/${scoped.model.id}`.toLowerCase(), scoped.model);
	for (const model of available) byRef.set(`${model.provider}/${model.id}`.toLowerCase(), model);
	const resolved: ScopedModel[] = [];
	for (const ref of refs) {
		const model = byRef.get(ref.replace(LEVEL_SUFFIX, "").toLowerCase());
		if (!model) continue;
		const thinkingLevel = LEVEL_SUFFIX.exec(ref)?.[1] as ScopedModel["thinkingLevel"];
		resolved.push(thinkingLevel ? { model, thinkingLevel } : { model });
	}
	return resolved;
}

function adoptScope(ctx: ExtensionContext, target: ScopedModel[]): boolean {
	(ctx.scopedModels as ScopedModel[]).splice(0, ctx.scopedModels.length, ...target);
	return modelKey(scopeRefs(ctx.scopedModels)) === modelKey(scopeRefs(target));
}

function parseResult(output: string): ResolveResult | undefined {
	try {
		const result = JSON.parse(output) as Partial<ResolveResult>;
		if (!Array.isArray(result.enabledModels) || !result.enabledModels.every((ref) => typeof ref === "string")) return;
		if (!result.sourceAnchors || typeof result.sourceAnchors !== "object" || Array.isArray(result.sourceAnchors)) return;
		for (const [modelId, anchors] of Object.entries(result.sourceAnchors)) {
			if (!modelId.includes("/") || !Array.isArray(anchors) || !anchors.every((anchor) => typeof anchor === "string")) return;
		}
		if (result.previousDefault !== null && typeof result.previousDefault !== "string") return;
		if (result.upgradedDefault !== null && typeof result.upgradedDefault !== "string") return;
		if ((result.previousDefault === null) !== (result.upgradedDefault === null)) return;
		for (const ref of [result.previousDefault, result.upgradedDefault]) {
			if (ref !== null && (!ref.includes("/") || ref.startsWith("/") || ref.endsWith("/"))) return;
		}
		if (result.previousDefault === result.upgradedDefault && result.previousDefault !== null) return;
		return result as ResolveResult;
	} catch {
		return undefined;
	}
}

function explicitModelSelection(): boolean {
	return process.argv.some((arg) => arg === "--model" || arg === "-m" || arg.startsWith("--model="));
}

function explicitScopeSelection(): boolean {
	return process.argv.some((arg) => arg === "--models" || arg.startsWith("--models="));
}

function explicitThinking(): boolean {
	return process.argv.some((arg) => arg === "--thinking" || arg.startsWith("--thinking="));
}

function parsePreflight(output: string): ResolvePreflight | undefined {
	try {
		const result = JSON.parse(output) as Partial<ResolvePreflight>;
		if (result.needsRefresh !== true) return;
		if (result.originalDefault !== null && typeof result.originalDefault !== "string") return;
		if (typeof result.originalDefault === "string" && (!result.originalDefault.includes("/") || result.originalDefault.startsWith("/") || result.originalDefault.endsWith("/"))) return;
		return result as ResolvePreflight;
	} catch {
		return undefined;
	}
}

function requestedThinking(): ScopedModel["thinkingLevel"] | undefined {
	const argument = process.argv.findIndex((arg) => arg === "--thinking" || arg.startsWith("--thinking="));
	if (argument < 0) return undefined;
	const current = process.argv[argument]!;
	const level = current === "--thinking" ? process.argv[argument + 1] : current.slice("--thinking=".length);
	return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level ?? "")
		? level as ScopedModel["thinkingLevel"]
		: undefined;
}

function matchesRef(model: ScopedModel["model"], ref: string): boolean {
	const separator = ref.indexOf("/");
	return separator > 0 && model.provider === ref.slice(0, separator) && model.id === ref.slice(separator + 1);
}

async function advanceActiveDefault(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	eventReason: string,
	result: ResolveResult,
	initialRegistry: readonly ScopedModel["model"][],
	targetScope: readonly ScopedModel[],
): Promise<void> {
	if (!result.previousDefault || !result.upgradedDefault) return;
	if (eventReason !== "startup" && eventReason !== "new") return;
	if (ctx.sessionManager.getBranch().some((entry) => entry.type === "message")) return;
	if (explicitModelSelection() || explicitScopeSelection()) return;

	const defaultIsScoped = ctx.scopedModels.length > 0
		? ctx.scopedModels.some(({ model }) => matchesRef(model, result.previousDefault!))
		: initialRegistry.some((model) => matchesRef(model, result.previousDefault!));
	const fallback = ctx.scopedModels[0]?.model ?? initialRegistry[0];
	const activeIsDefault = ctx.model && matchesRef(ctx.model, result.previousDefault);
	const activeIsFallback = !defaultIsScoped && ctx.model && fallback &&
		ctx.model.provider === fallback.provider && ctx.model.id === fallback.id;
	const target = targetScope.find((entry) => matchesRef(entry.model, result.upgradedDefault!));
	if ((!activeIsDefault && !activeIsFallback) || (ctx.model && matchesRef(ctx.model, result.upgradedDefault))) return;
	if (!target) return;

	const thinking = requestedThinking() ?? (explicitThinking() ? (ctx.thinkingLevel ?? pi.getThinkingLevel()) : target.thinkingLevel);
	let changed: boolean;
	try {
		changed = await pi.setModel(target.model);
	} catch (error) {
		ctx.ui.notify(`Scoped models: could not activate upgraded default ${result.upgradedDefault} — ${String(error)}`, "warning");
		return;
	}
	if (!changed) {
		ctx.ui.notify(`Scoped models: could not activate upgraded default ${result.upgradedDefault}`, "warning");
		return;
	}

	if (thinking) pi.setThinkingLevel(thinking);
}

export default function (pi: ExtensionAPI) {
	let startRefs: string[] = [];
	let startSourceAnchors: Record<string, string[]> = {};
	let stale = false;

	pi.on("session_start", async (event, ctx) => {
		startRefs = scopeRefs(ctx.scopedModels);
		startSourceAnchors = {};
		stale = false;
		const script = applyScript();
		if (!script) return;

		const initialRegistry = ctx.modelRegistry.getAvailable();
		const initialAvailable = initialRegistry.map(({ provider, id }) => `${provider}/${id}`);
		const recoveryCandidate = (event.reason === "startup" || event.reason === "reload") && !explicitScopeSelection();
		const initialCatalog = recoveryCandidate
			? ctx.modelRegistry.getAll().map(({ provider, id }) => `${provider}/${id}`)
			: undefined;
		const initialRequest = recoveryCandidate
			? { available: initialAvailable, catalog: initialCatalog }
			: initialAvailable;
		const resolution = run(script, ["--resolve"], JSON.stringify(initialRequest));
		if (resolution.error) {
			stale = true;
			ctx.ui.notify(`Scoped models: resolve failed — ${resolution.error}`, "warning");
			return;
		}
		let result = parseResult(resolution.out ?? "");
		let registry = initialRegistry;
		if (!result) {
			const preflight = parsePreflight(resolution.out ?? "");
			if (!preflight || !recoveryCandidate) {
				stale = true;
				ctx.ui.notify("Scoped models: resolver returned invalid output", "warning");
				return;
			}
			try {
				execFileSync("update-pi-config", [], { timeout: UPDATE_TIMEOUT_MS, stdio: "ignore" });
			} catch {}
			try {
				await ctx.modelRegistry.refresh();
			} catch {}
			registry = ctx.modelRegistry.getAvailable();
			const finalRequest = {
				available: registry.map(({ provider, id }) => `${provider}/${id}`),
				catalog: ctx.modelRegistry.getAll().map(({ provider, id }) => `${provider}/${id}`),
				originalDefault: preflight.originalDefault,
			};
			const finalResolution = run(script, ["--resolve"], JSON.stringify(finalRequest));
			result = finalResolution.out && !finalResolution.error ? parseResult(finalResolution.out) : undefined;
			if (!result) {
				registry = initialRegistry;
				const fallbackRequest = {
					available: initialAvailable,
					catalog: initialCatalog,
					originalDefault: preflight.originalDefault,
				};
				const fallback = run(script, ["--resolve"], JSON.stringify(fallbackRequest));
				result = fallback.out && !fallback.error ? parseResult(fallback.out) : undefined;
				if (!result) {
					stale = true;
					ctx.ui.notify("Scoped models: resolve failed after catalog refresh", "warning");
					return;
				}
			}
		}

		startSourceAnchors = result.sourceAnchors;
		const target = resolveScope(result.enabledModels, registry, ctx.scopedModels);
		const unresolved = result.enabledModels.length > 0 && target.length === 0;
		if (explicitScopeSelection()) {
			stale = true;
			if (modelKey(startRefs) !== modelKey(scopeRefs(target))) ctx.ui.notify(RESTART_NOTICE, "info");
			return;
		}
		if (unresolved) {
			stale = true;
			ctx.ui.notify(RESTART_NOTICE, "info");
			return;
		}

		const eventReason = event.reason;
		await advanceActiveDefault(pi, ctx, eventReason, result, initialRegistry, target);
		if (modelKey(startRefs) === modelKey(scopeRefs(target))) return;
		if (!adoptScope(ctx, target)) {
			stale = true;
			ctx.ui.notify(RESTART_NOTICE, "info");
			return;
		}
		startRefs = scopeRefs(ctx.scopedModels);
		ctx.ui.notify("Scoped models restored from the dotfiles list", "info");
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (stale) return;
		const script = applyScript();
		if (!script) return;
		const current = scopeRefs(ctx.scopedModels);
		if (modelKey(current) === modelKey(startRefs)) return;
		const available = ctx.modelRegistry.getAvailable().map(({ provider, id }) => `${provider}/${id}`);
		const { error } = run(script, ["--save"], JSON.stringify({ start: startRefs, current, available, sourceAnchors: startSourceAnchors }));
		if (error) ctx.ui.notify(`Scoped models: could not save — ${error}`, "warning");
	});
}
