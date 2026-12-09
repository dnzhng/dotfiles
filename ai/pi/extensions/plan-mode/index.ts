/**
 * Plan Mode Extension
 *
 * Read-only exploration mode for safe code analysis.
 * When enabled, built-in write tools are disabled.
 *
 * Features:
 * - /plan command or Ctrl+Alt+P to toggle
 * - Model routing: entering plan mode switches the session to a stronger planning
 *   model (claude-opus-5-5) and leaving/executing restores the previous model —
 *   session-scoped via pi.setModel, so the configured default is untouched
 * - Per-plan execution and review targets: the post-plan menu can pin the model and
 *   thinking level used to execute this plan and the one review subagents run on,
 *   independent of the planning model; cleared when plan mode is toggled or a new
 *   plan starts. Model pickers list scoped models (enabledModels / --models) first.
 * - Bash restricted to allowlisted read-only commands
 * - Extracts numbered plan steps from "Plan:" sections
 * - [DONE:n] markers to complete steps during execution
 * - Progress tracking widget during execution
 * - Interactive questionnaire tool: ask the user clarifying questions mid-plan
 *   (options + free-form answers) so context lands before the final plan
 * - Structured plan format (Title / Context / Approach / Multi-Agent Team Structure / Plan /
 *   Verification / Files touched) with subagent orchestration guidance adapted from the
 *   user's Claude planning setup (ai/claude/CLAUDE.md)
 * - Saves each plan as a timestamped .md to the shared plans store, named from the plan's
 *   Title line (the actual work, not the request wording); one file per plan-mode session —
 *   revisions update it in place
 * - Age-based cleanup of the plans store at session start: plans 2+ weeks old (by filename
 *   timestamp) are deleted after a per-plan double-check; `permanent: true` in frontmatter
 *   exempts a plan. Skipped when the plans repo is behind its upstream — a pending sync
 *   would pull plan deletions made on another machine, so prompting now races with that
 *   sync (the file can vanish between scan and confirm); cleanup runs next session in sync
 * - Post-execution prompt: when a plan finishes executing, offer to delete its file on the
 *   spot (executed plans are safe to delete once their work lands), keep it, or keep it
 *   permanently
 * - "Execute in a fresh session" (menu option / /plan-exec-fresh): clears context and executes
 *   off the plan file alone — seeds execution state into a replacement session via
 *   ctx.newSession, which is only available on command contexts (agent_end queues the
 *   command as a follow-up user message)
 * - Side-panel integration (optional): when the side-panel extension reports the terminal
 *   is wide enough (bus.capable via ../side-panel/bus.ts), the executing todo list is
 *   published to the sidebar instead of the above-editor widget, and the post-plan
 *   "what next?" menu renders in the right margin instead of a ctx.ui.select that
 *   replaces the editor. Without side-panel (or on a narrow terminal), behavior is
 *   byte-for-byte identical to before.
 *
 * Plans are saved as timestamped markdown files (one per plan-mode session; revisions
 * overwrite the session's file) to the shared plans store: ~/.pi/agent/memory/.plans — inside the
 * memory-store symlink (private/ai/shared/memory/agent/.plans; the dot-prefix
 * sorts it above the per-project memory folders); $PI_AGENT_STORE points at
 * the shared store root, resolved as <root>/memory/agent/.plans. The extension writes these
 * itself (plan-mode tool restrictions only gate the agent's tools), so plans
 * stay referenceable across sessions and harnesses without living in context.
 *
 * Planning style follows the user's Working Principles (~/.pi/agent/AGENTS.md):
 * state assumptions, surface interpretations, simplicity first, surgical
 * changes, and a verify check per plan step.
 */

import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	getSupportedThinkingLevels,
	type Api,
	type AssistantMessage,
	type Model,
	type ModelThinkingLevel,
	type TextContent,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ScopedModel } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { getBus, publishBus } from "../side-panel/bus.ts";
import { registerQuestionnaireTool } from "./questionnaire.ts";
import {
	extractPlanTitle,
	extractTodoItems,
	isPermanentPlan,
	isSafeCommand,
	markCompletedSteps,
	markPlanPermanent,
	planFileDate,
	planFileName,
	type TodoItem,
} from "./utils.ts";

// Tools
const PLAN_MODE_TOOLS = ["read", "bash", "grep", "find", "ls", "questionnaire", "subagent"];
const NORMAL_MODE_TOOLS = ["read", "bash", "edit", "write"];
const PLAN_MODE_DISABLED_TOOLS = new Set<string>(["edit", "write"]);
const PLAN_MANAGED_TOOLS = new Set<string>([...PLAN_MODE_TOOLS, ...NORMAL_MODE_TOOLS]);
// Prefix of the user message sent by the "Refine the plan" flow — signals an in-place plan update
const REFINE_MARKER = "[PLAN MODE - REFINE THE PLAN]";

interface ExecutionConfig {
	provider: string;
	id: string;
	thinkingLevel: ModelThinkingLevel;
}

type ExecutionRoute = "delegated" | "inline";

interface PlanModeState {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
	toolsBeforePlanMode?: string[];
	lastPlanFile?: string;
	lastPlanBodyHash?: string;
	modelBeforePlanMode?: { provider: string; id: string; thinkingLevel?: ModelThinkingLevel };
	executionConfig?: ExecutionConfig;
	executionRoute?: ExecutionRoute;
	reviewConfig?: ExecutionConfig;
}

// Model used while plan mode is active (session-scoped switch; restored on exit).
const PLAN_MODEL = { provider: "instacart-anthropic", id: "claude-opus-5-5@default" } as const;

const modelKey = (model: Model<Api>): string => `${model.provider}/${model.id}`;

function orderModelsScopedFirst(
	available: readonly Model<Api>[],
	scoped: readonly ScopedModel[],
): Model<Api>[] {
	const byKey = new Map(available.map((model) => [modelKey(model), model]));
	const ordered: Model<Api>[] = [];
	const seen = new Set<string>();
	for (const { model } of scoped) {
		const key = modelKey(model);
		const match = byKey.get(key);
		if (!match || seen.has(key)) continue;
		seen.add(key);
		ordered.push(match);
	}
	for (const model of available) {
		const key = modelKey(model);
		if (seen.has(key)) continue;
		seen.add(key);
		ordered.push(model);
	}
	return ordered;
}

// Type guard for assistant messages
function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

// Extract text content from an assistant message
function getTextContent(message: AssistantMessage): string {
	return message.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function getCompletionText(message: AssistantMessage): string {
	return message.content
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return block.thinking;
			return "";
		})
		.join("\n");
}

// Extract text content from a user message (string or block content)
function getUserText(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((block): block is TextContent => (block as { type?: string }).type === "text")
			.map((block) => block.text)
			.join("\n");
	}
	return undefined;
}

/**
 * Whether the git repo containing the plans store is behind its upstream — i.e. the
 * remote has commits (plan deletions made on another machine) not yet pulled here.
 * Best-effort fetch first so the comparison reflects the remote; any git error (no
 * upstream, offline, not a repo) returns false so cleanup proceeds normally rather
 * than silently never running when git is unavailable.
 */
async function isPlansRepoBehind(dir: string): Promise<boolean> {
	await new Promise<void>((resolve) => {
		execFile("git", ["-C", dir, "fetch", "--quiet"], { timeout: 15000 }, () => resolve());
	});
	try {
		const counts = execFileSync("git", ["-C", dir, "rev-list", "--left-right", "--count", "HEAD...@{u}"], {
			stdio: ["ignore", "pipe", "ignore"],
		})
			.toString()
			.trim();
		const behind = Number(counts.split(/\s+/)[1]);
		return Number.isFinite(behind) && behind > 0;
	} catch {
		return false;
	}
}

/** Plans store: $PI_AGENT_STORE/memory/agent/.plans, else ~/.pi/agent/memory/.plans; undefined if neither exists. */
function plansDir(): string | undefined {
	const shared = process.env.PI_AGENT_STORE;
	if (shared) {
		const dir = join(shared, "memory", "agent", ".plans");
		if (existsSync(dir)) return dir;
	}
	const conventional = join(homedir(), ".pi/agent/memory/.plans");
	if (existsSync(conventional)) return conventional;
	return undefined;
}

/**
 * Save the plan as a timestamped markdown file; with existingPath (a refinement), overwrite
 * that file instead of creating a new one. Returns the path, or undefined when unsaved.
 */
function writePlanFile(
	planText: string,
	slugSource: string,
	cwd: string,
	ctx: ExtensionContext,
	existingPath?: string,
): string | undefined {
	const dir = existingPath ? undefined : plansDir();
	const path = existingPath ?? (dir ? join(dir, planFileName(slugSource, new Date())) : undefined);
	if (!path) {
		ctx.ui.notify("Plan not saved: no plans store (run ai/pi/install.sh or set $PI_AGENT_STORE)", "warning");
		return undefined;
	}
	const content = `---\ncreated: ${new Date().toISOString()}\ncwd: ${cwd}\n---\n\n${planText.trim()}\n`;
	try {
		writeFileSync(path, content);
	} catch (err) {
		ctx.ui.notify(`Plan not saved: ${err}`, "warning");
		return undefined;
	}
	ctx.ui.notify(`Plan ${existingPath ? "updated" : "saved"}: ${path.replace(homedir(), "~")}`, "info");
	return path;
}

/**
 * Post-execution plan-file prompt — executed plans are safe to delete once their work
 * lands, so offer to delete the file on the spot. Returns true when the file was deleted.
 * Skipped headless (no one to ask); Esc keeps the file.
 */
async function promptForExecutedPlanFile(ctx: ExtensionContext, planFile: string): Promise<boolean> {
	if (!ctx.hasUI || !existsSync(planFile)) return false;
	const choice = await ctx.ui.select("Plan executed. What should happen to the plan file?", [
		"Delete the plan file",
		"Keep it (auto-deletes after 2 weeks)",
		"Keep it permanently",
	]);
	try {
		if (choice === "Delete the plan file") {
			unlinkSync(planFile);
			ctx.ui.notify(`Deleted executed plan: ${planFile.replace(homedir(), "~")}`, "info");
			return true;
		}
		if (choice === "Keep it permanently") {
			writeFileSync(planFile, markPlanPermanent(readFileSync(planFile, "utf8")));
			ctx.ui.notify("Plan marked permanent.", "info");
		}
		// Keep / Esc: leave the file; age-based cleanup still applies
	} catch (err) {
		ctx.ui.notify(`Plan file action failed: ${err}`, "warning");
	}
	return false;
}

const PLAN_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Age-based plan cleanup, run at session start: plans 2+ weeks old (by filename
 * timestamp) are deleted, unless frontmatter marks them `permanent: true`. Each
 * expired plan gets a double-check first — delete, or keep permanently. Esc skips
 * (decide later; re-asked next session). Skipped entirely headless: no one to
 * double-check with.
 */
async function cleanupExpiredPlans(ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) return;
	const dir = plansDir();
	if (!dir) return;

	// Skip when the plans repo is behind its upstream: a pending sync will pull plan
	// deletions made on another machine, so prompting now races with that sync (the
	// file can vanish between the scan and the confirm). Cleanup runs next session
	// once in sync; any genuinely-local expired plans are just deferred one session.
	if (await isPlansRepoBehind(dir)) {
		ctx.ui.notify("Plan cleanup skipped: dotfiles behind — sync to pull deletions made elsewhere.", "info");
		return;
	}

	const expired: { path: string; name: string; title: string; days: number }[] = [];
	for (const name of readdirSync(dir)) {
		const date = planFileDate(name);
		if (!date) continue; // not a plan file (e.g. README.md)
		const ageMs = Date.now() - date.getTime();
		if (ageMs < PLAN_MAX_AGE_MS) continue;
		const path = join(dir, name);
		let content: string;
		try {
			content = readFileSync(path, "utf8");
		} catch {
			continue;
		}
		if (isPermanentPlan(content)) continue;
		expired.push({ path, name, title: extractPlanTitle(content) ?? name, days: Math.floor(ageMs / (24 * 60 * 60 * 1000)) });
	}

	for (const plan of expired) {
		const choice = await ctx.ui.select(`Plan "${plan.title}" is ${plan.days} days old. Delete it?`, [
			"Delete",
			"Keep permanently (never auto-delete)",
		]);
		// A concurrent dotfiles sync may remove the file between the scan and this confirm;
		// treat already-gone as handled (the plan was deleted elsewhere) instead of erroring.
		if (!existsSync(plan.path)) {
			if (choice !== undefined) ctx.ui.notify(`Plan already removed elsewhere: ${plan.name}`, "info");
			continue;
		}
		try {
			if (choice === "Delete") {
				unlinkSync(plan.path);
				ctx.ui.notify(`Deleted expired plan: ${plan.name}`, "info");
			} else if (choice?.startsWith("Keep")) {
				writeFileSync(plan.path, markPlanPermanent(readFileSync(plan.path, "utf8")));
				ctx.ui.notify(`Plan marked permanent: ${plan.name}`, "info");
			}
			// undefined (Esc): leave the file; the double-check re-asks next session
		} catch (err) {
			ctx.ui.notify(`Plan cleanup failed for ${plan.name}: ${err}`, "warning");
		}
	}
}

const EXECUTE_DELEGATED_ACTION = "Execute with subagents (track progress)";
const EXECUTE_INLINE_ACTION = "Execute inline (track progress)";
const CONFIGURE_EXECUTION_ACTION = "Configure execution model & thinking";
const CONFIGURE_REVIEW_ACTION = "Configure review model & thinking";
const EXECUTION_DEFAULTS = "worker defaults / pre-plan model inline / session default fresh";
const EXECUTION_RESET_LABEL = `(reset to ${EXECUTION_DEFAULTS})`;
const REVIEW_RESET_LABEL = "(reset to agent defaults)";

const PLAN_ACTIONS = [
	EXECUTE_DELEGATED_ACTION,
	EXECUTE_INLINE_ACTION,
	"Execute in a fresh session (clear context)",
	CONFIGURE_EXECUTION_ACTION,
	CONFIGURE_REVIEW_ACTION,
	"Stay in plan mode",
	"Refine the plan",
] as const;

/**
 * Post-plan "what next?" menu. When the side panel is capable, publish the menu to
 * the bus — side-panel renders it in the right margin and resolves the choice back
 * (Esc / narrow-resize resolve undefined = stay, matching the select-cancel path).
 * Otherwise fall back to the stock editor-replacing select.
 */
function selectPlanAction(
	ctx: ExtensionContext,
	executionLabel: string,
	reviewLabel: string,
): Promise<string | undefined> {
	const title = `Plan mode - what next? [execute with ${executionLabel} | review with ${reviewLabel}]`;
	if (!getBus().capable) {
		return ctx.ui.select(title, [...PLAN_ACTIONS]);
	}
	return new Promise<string | undefined>((resolve) => {
		publishBus({
			menu: {
				title,
				options: [...PLAN_ACTIONS],
				resolve: (choice) => {
					// Clear before resolving so the sidebar drops the menu immediately.
					if (getBus().menu) publishBus({ menu: null });
					resolve(choice);
				},
			},
		});
	});
}

const PLAN_MODE_PROMPT = `[PLAN MODE ACTIVE]
You are in plan mode - a read-only exploration mode for safe code analysis and planning.

Restrictions:
- Built-in edit and write tools are disabled
- Other currently active tools remain available
- Bash is restricted to an allowlist of read-only commands (read-only git/gh inspection included)
- Do NOT attempt to make changes - just describe what you would do
- Read-only bash succeeding (git status, gh pr view, ls) does NOT mean plan mode is off. If a write command is blocked, do not retry it or work around it - finish presenting the plan; the user chooses when to execute.

Before planning:
- Read the repo's AGENTS.md / CLAUDE.md if the task touches an area you haven't worked in.
- State assumptions explicitly. If multiple interpretations exist, surface them — do not silently pick one.
- Explore enough of the codebase that every step names real files/symbols, not placeholders.

Execution handoffs:
- In the Multi-Agent Team Structure, give each implementation lane its plan step numbers, owned files, dependencies, and verify check.
- Default to one in-place worker for small or coupled work. Independent lanes with non-overlapping files and no unmet dependencies can prepare patches in parallel from the current checkout without editing it. The parent applies and verifies them serially. Only use isolated checkouts for concurrent writers if the user explicitly opts in; honor repo-specific setup (e.g. Carrot graft).
- The parent verifies accepted changes before marking any step [DONE:n].

Asking the user (interactive planning):
- Use the questionnaire tool when intent, scope, or approach is genuinely ambiguous, or a decision is worth confirming before the plan is final. Ask EARLY — after initial exploration, before presenting the plan — so answers shape the plan instead of causing refine cycles.
- Batch related questions into ONE questionnaire call (up to 4), each with 2-4 concrete options, recommended option first. The user can always pick "Type something" to answer free-form.
- If the user cancels the questionnaire, do not re-ask the same questions — proceed with stated assumptions. If the tool errors (no interactive UI), ask in plain text in your response instead.

Plan design (multi-agent):
- For genuinely ambiguous or cross-cutting work, launch 3 planning subagents in parallel via the
  subagent tool — each gets the same context (exploration results, requirements, constraints)
  and designs a full plan independently, with no communication between them. Planning is
  read-only: subagents propose plans, they do not implement.
- Amalgamate the proposals into the final plan: take the strongest ideas from each, and say why
  the chosen approach beats the alternatives.
- Right-size: skip the 3-subagent design phase for small changes (< ~50 LOC or single-file) —
  design solo.

Planning style (user preferences):
- Simplicity first: minimum changes that solve the problem; no speculative features, abstractions, or configurability.
- Surgical: touch only what the request requires; no drive-by refactors, comment tweaks, or formatting.
- Goal-driven: turn the task into verifiable goals. Each step gets a verify check (test command, typecheck, lint, or manual check) so completion is provable.
- Respect repo rules: no commits unless explicitly asked; DB migrations land separately before implementation.

Output format:

Title: Short descriptive title naming the actual work (describe the change, not the request
wording: "Add signup gate for XRS", not "I want a plan for gating signup")

## Context
Current state, the problem, and the goal after the change. Brief.

## Approach
The design decision and why; alternatives considered, briefly. For amalgamated plans, credit
which proposal each key idea came from.

## Multi-Agent Team Structure
How execution will be coordinated. Right-size the team to the task — but every plan, small
ones included, ends with the review team on the implemented diff:
- Implementation: list independent lanes and dependencies. Use one in-place worker for
  small or coupled work; for independent lanes, prepare patches in parallel without
  worktrees and apply them serially. Concurrent writers need explicitly approved isolation.
- Review team (parallel, after implementation — always): reviewer subagents on the diff,
  one per focus — code review (style, AGENTS.md compliance, pattern adherence),
  silent-failure hunt (error-handling correctness), test-coverage analysis, lint/format of
  changed files, and a comment audit (flag over-added comments: narrative restatement,
  change narration, redundant JSDoc — dispatch the comment-sweeper subagent with the
  changed-file list to do the actual removal). Reviewers report findings and suggestions
  immediately; fix what applies before moving on.
- Cleanup (sequential, after review): simplify the implementation, then a final staff-level
  review of the full diff (correctness, edge cases, architectural fit, production-ready?).

## Plan
1. First step description (files touched) — verify: <check>
2. Second step description — verify: <check>
...
End with the review pass (launch the review team, fix applicable findings) as one of the
last numbered steps — never leave it implied, so it's tracked like every other step.

## Verification
End-to-end checks after all steps land (manual flows, full test suite, typecheck).

## Files touched
- New: ...
- Modified: ...
- Intentionally unchanged: ...`;

export default function planModeExtension(pi: ExtensionAPI): void {
	let planModeEnabled = false;
	let executionMode = false;
	let todoItems: TodoItem[] = [];
	let toolsBeforePlanMode: string[] | undefined;
	let lastPlanFile: string | undefined;
	let lastPlanBodyHash: string | undefined;
	let modelBeforePlanMode: { provider: string; id: string; thinkingLevel?: ModelThinkingLevel } | undefined;
	let executionConfig: ExecutionConfig | undefined;
	let executionRoute: ExecutionRoute | undefined;
	let reviewConfig: ExecutionConfig | undefined;

	registerQuestionnaireTool(pi);

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only exploration)",
		type: "boolean",
		default: false,
	});

	function updateStatus(ctx: ExtensionContext): void {
		// Footer status
		if (executionMode && todoItems.length > 0) {
			const completed = todoItems.filter((t) => t.completed).length;
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("accent", `📋 ${completed}/${todoItems.length}`));
		} else if (planModeEnabled) {
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("warning", "⏸ plan"));
		} else {
			ctx.ui.setStatus("plan-mode", undefined);
		}

		// Publish todos for the side panel (null when nothing to show). The sidebar
		// renders them only when bus.capable; max-width splices them into the margin.
		publishBus({
			todos:
				executionMode && todoItems.length > 0
					? { items: todoItems.map((t) => ({ ...t })), executing: true }
					: null,
		});

		// Widget showing todo list — suppressed when the sidebar is live (no double display).
		if (executionMode && todoItems.length > 0 && !getBus().capable) {
			const lines = todoItems.map((item) => {
				const text = item.text.length > 60 ? `${item.text.slice(0, 57)}...` : item.text;
				if (item.completed) {
					return (
						ctx.ui.theme.fg("success", "☑ ") + ctx.ui.theme.fg("muted", ctx.ui.theme.strikethrough(text))
					);
				}
				return `${ctx.ui.theme.fg("muted", "☐ ")}${text}`;
			});
			ctx.ui.setWidget("plan-todos", lines);
		} else {
			ctx.ui.setWidget("plan-todos", undefined);
		}
	}

	function uniqueToolNames(toolNames: string[]): string[] {
		return [...new Set(toolNames)];
	}

	function getPlanModeTools(activeToolNames: string[]): string[] {
		return uniqueToolNames([
			...activeToolNames.filter((name) => !PLAN_MODE_DISABLED_TOOLS.has(name)),
			...PLAN_MODE_TOOLS,
		]);
	}

	function getNormalModeTools(activeToolNames: string[]): string[] {
		return uniqueToolNames([
			...NORMAL_MODE_TOOLS,
			...activeToolNames.filter((name) => !PLAN_MANAGED_TOOLS.has(name)),
		]);
	}

	function enablePlanModeTools(): void {
		if (toolsBeforePlanMode === undefined) {
			toolsBeforePlanMode = pi.getActiveTools();
		}
		pi.setActiveTools(getPlanModeTools(toolsBeforePlanMode));
	}

	function restoreNormalModeTools(): void {
		pi.setActiveTools(toolsBeforePlanMode ?? getNormalModeTools(pi.getActiveTools()));
		toolsBeforePlanMode = undefined;
	}

	function enableDelegationTools(): void {
		const registered = new Set(pi.getAllTools().map(({ name }) => name));
		const tools = ["subagent", "subagent_supervisor"].filter((name) => registered.has(name));
		pi.setActiveTools(uniqueToolNames([...pi.getActiveTools(), ...tools]));
	}

	function persistState(): void {
		pi.appendEntry("plan-mode", {
			enabled: planModeEnabled,
			todos: todoItems.map((todo) => ({ ...todo })),
			executing: executionMode,
			toolsBeforePlanMode,
			lastPlanFile,
			lastPlanBodyHash,
			modelBeforePlanMode,
			executionConfig,
			executionRoute,
			reviewConfig,
		});
	}

	// Session-scoped model routing for plan mode: a stronger model plans, the
	// pre-plan model executes. Both are no-ops when the target is already active
	// or missing from the registry (model is registry-scoped, not a hard dep).
	async function switchToPlanModel(ctx: ExtensionContext): Promise<void> {
		const target = ctx.modelRegistry.find(PLAN_MODEL.provider, PLAN_MODEL.id);
		if (!target) {
			ctx.ui.notify(`Plan model not found: ${PLAN_MODEL.provider}/${PLAN_MODEL.id}`, "warning");
			return;
		}
		if (ctx.model && ctx.model.provider === target.provider && ctx.model.id === target.id) return;
		const ok = await pi.setModel(target);
		if (ok) {
			ctx.ui.notify(`Plan mode model: ${target.id}`);
		} else {
			ctx.ui.notify(`Could not switch to plan model ${PLAN_MODEL.id} (auth not configured)`, "warning");
		}
	}

	async function restoreModelBeforePlan(ctx: ExtensionContext, forExecution = false): Promise<boolean> {
		const saved = modelBeforePlanMode;
		if (!saved) return true;
		const hint = forExecution ? " Or choose inline execution with a configured model." : "";
		if (ctx.model?.provider !== saved.provider || ctx.model.id !== saved.id) {
			const target = ctx.modelRegistry.find(saved.provider, saved.id);
			if (!target) {
				ctx.ui.notify(`Pre-plan model not found: ${saved.provider}/${saved.id}. Restore it and try again.${hint}`, "warning");
				return false;
			}
			if (!(await pi.setModel(target))) {
				ctx.ui.notify(`Could not restore pre-plan model ${target.id}. Check its credentials.${hint}`, "warning");
				return false;
			}
			ctx.ui.notify(`Model restored: ${target.id}`);
		}
		if (saved.thinkingLevel) pi.setThinkingLevel(saved.thinkingLevel);
		modelBeforePlanMode = undefined;
		return true;
	}

	function executionLabel(): string {
		return executionConfig
			? `${executionConfig.provider}/${executionConfig.id} @ ${executionConfig.thinkingLevel}`
			: EXECUTION_DEFAULTS;
	}

	function reviewLabel(): string {
		return reviewConfig
			? `${reviewConfig.provider}/${reviewConfig.id} @ ${reviewConfig.thinkingLevel}`
			: "agent defaults";
	}

	function resolveConfiguredModel(
		ctx: ExtensionContext,
		config: ExecutionConfig,
		kind: "Execution" | "Review",
	): Model<Api> | undefined {
		const target = ctx.modelRegistry.find(config.provider, config.id);
		if (!target) {
			ctx.ui.notify(`${kind} model not found: ${config.provider}/${config.id}`, "warning");
			return undefined;
		}
		if (!getSupportedThinkingLevels(target).includes(config.thinkingLevel)) {
			ctx.ui.notify(
				`${target.id} no longer supports thinking level ${config.thinkingLevel} — reconfigure or reset the ${kind.toLowerCase()} model.`,
				"warning",
			);
			return undefined;
		}
		if (!ctx.modelRegistry.getAvailable().some((m) => m.provider === target.provider && m.id === target.id)) {
			ctx.ui.notify(
				`${kind} model ${target.id} is unavailable (authentication not configured) — reconfigure or reset the ${kind.toLowerCase()} model.`,
				"warning",
			);
			return undefined;
		}
		return target;
	}

	async function applyExecutionConfig(ctx: ExtensionContext): Promise<boolean> {
		if (executionRoute === "delegated") {
			if (executionConfig && !resolveConfiguredModel(ctx, executionConfig, "Execution")) return false;
			return restoreModelBeforePlan(ctx, true);
		}
		if (!executionConfig) return restoreModelBeforePlan(ctx, true);
		const target = resolveConfiguredModel(ctx, executionConfig, "Execution");
		if (!target) return false;
		if (!(await pi.setModel(target))) {
			ctx.ui.notify(`Could not switch to execution model ${target.id} (auth not configured)`, "warning");
			return false;
		}
		pi.setThinkingLevel(executionConfig.thinkingLevel);
		modelBeforePlanMode = undefined;
		return true;
	}

	async function pickModelConfig(
		ctx: ExtensionContext,
		title: string,
		resetLabel: string,
	): Promise<ExecutionConfig | "reset" | undefined> {
		const models = orderModelsScopedFirst(ctx.modelRegistry.getAvailable(), ctx.scopedModels);
		if (models.length === 0) {
			ctx.ui.notify("No models available — cannot configure a model.", "warning");
			return undefined;
		}
		const choice = await ctx.ui.select(title, [resetLabel, ...models.map(modelKey)]);
		if (choice === undefined) return undefined;
		if (choice === resetLabel) return "reset";
		const model = models.find((m) => modelKey(m) === choice);
		if (!model) return undefined;
		const level = await ctx.ui.select(`Thinking level for ${modelKey(model)}`, [
			...getSupportedThinkingLevels(model),
		]);
		if (level === undefined) return undefined;
		return { provider: model.provider, id: model.id, thinkingLevel: level as ModelThinkingLevel };
	}

	async function configureExecution(ctx: ExtensionContext): Promise<void> {
		const current = executionConfig ? ` — current: ${executionLabel()}` : "";
		const picked = await pickModelConfig(ctx, `Execution model${current}`, EXECUTION_RESET_LABEL);
		if (picked === undefined) return;
		executionConfig = picked === "reset" ? undefined : picked;
		ctx.ui.notify(`Execution: ${executionLabel()}`, "info");
	}

	async function configureReview(ctx: ExtensionContext): Promise<void> {
		const current = reviewConfig ? ` — current: ${reviewLabel()}` : "";
		const picked = await pickModelConfig(ctx, `Review model${current}`, REVIEW_RESET_LABEL);
		if (picked === undefined) return;
		reviewConfig = picked === "reset" ? undefined : picked;
		ctx.ui.notify(picked === "reset" ? "Review will use the agent defaults." : `Review: ${reviewLabel()}`, "info");
	}

	function reviewModelInstruction(): string {
		if (!reviewConfig) return "";
		return `Review model: launch every review-team subagent and the final staff-level review with model "${reviewConfig.provider}/${reviewConfig.id}:${reviewConfig.thinkingLevel}" (subagent model param); comment-sweeper keeps its default.`;
	}

	function executionInstructions(route?: ExecutionRoute): string {
		if (route === "delegated") {
			const subagentTool = pi.getAllTools().find((tool) => tool.name === "subagent");
			const supportsLabels = !!(subagentTool?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties?.label;
			const labelInstruction = supportsLabels
				? "For direct subagent launches, set a short purpose-first label that includes the plan step number (for example, ‘Step 2 · checkout fix’); label each runs.all child the same way using its existing label property."
				: "";
			const workerModel = executionConfig
				? `Set each implementation subagent's model parameter to "${executionConfig.provider}/${executionConfig.id}:${executionConfig.thinkingLevel}". Do not apply this target to the parent session.`
				: "Use implementation workers' configured defaults; do not change the parent session model.";
			return `Delegated implementation: read the full plan before dispatch. Use the native subagent tool with async: true and agent "worker" for implementation. If needed, first activate it with subagents_enable. Use one in-place worker (worktree: false) for small or coupled work. For independent lanes with non-overlapping owned files and no unmet dependencies, use an async runs.all workflow with agent "plan-patch-worker", worktree: false, and a separate output artifact per lane. These workers have no checkout-writing tools and return unified diffs. Stop all writes to the shared checkout while workers prepare patches so they see a stable base. After this batch settles, inspect each patch for unexpected files or changes, ensure it ends in a newline, run git apply --check --recount, then apply it with git apply --recount. Apply one patch at a time and stop on any check failure. Workers that need to edit or run checks against actual edits must run serially in the shared checkout unless the user explicitly opts into isolated checkouts. For isolated writers, check clean-base eligibility and honor repo-specific setup such as Carrot graft. A plan's worktree suggestion alone is not opt-in.
For each handoff pass the plan path or relevant plan text, step numbers, owned files, dependencies, verify check, and whether the worker may edit or must return a patch only.
${workerModel}
${labelInstruction}
Tell workers to send one-line updates at meaningful implementation and verification milestones, and immediately on blockers, through contact_supervisor({ reason: "progress_update", message: "..." }); use contact_supervisor({ reason: "need_decision", message: "..." }) for a blocking decision and wait. Keep the parent available for decisions and don't write concurrently in a worker's checkout. Yield for native completion; do not poll or wait with bg_wait. Before any dispatch, reconcile existing run IDs and handoffs for these steps. Never relaunch a step with a live run. On launch failure or unknown run state, stop and report what ran and what remains; don't silently retry, duplicate a writer, or switch to inline.
After workers finish, inspect and integrate their changes, resolve conflicts, run the combined verify checks, and only then include [DONE:n] for each accepted step. A worker's completion alone is not acceptance. Then run the review/quality pass and comment-sweeper on the integrated changed-file list. Do not commit anything unless the user explicitly asks.`;
		}
		if (route === "inline") {
			return `Inline implementation: complete the remaining implementation steps in this parent session; do not delegate implementation lanes.
After each step, run its verify check and include [DONE:n] only after verification. After implementation, run the plan's review team and the comment-sweeper on the changed-file list per the AGENTS.md zero-comment policy. Do not commit anything unless the user explicitly asks.`;
		}
		return `Follow the plan's Multi-Agent Team Structure section when it has one, without allocating
new worktrees unless the user explicitly opts in. In a shared checkout, independent workers
can prepare patches in parallel; apply them serially or run in-place writers serially.
After implementation, run a parallel quality pass (review, silent-failure hunt, test coverage, lint/format),
simplify, and run a final staff-level review.
Comment audit (always): as part of the review pass, dispatch the comment-sweeper subagent on the
changed files so it strips over-added comments per the AGENTS.md zero-comment policy.
Small plans without that section: implement inline, then the quality pass.
After each step passes its verify check, include a [DONE:n] tag.
Do not commit anything unless the user explicitly asks.`;
	}

	function conductorBlocksPlan(ctx: ExtensionContext): boolean {
		const sessionId = ctx.sessionManager.getSessionId();
		const entries = ctx.sessionManager.getEntries() as {
			type: string;
			customType?: string;
			data?: { owner?: string; enabled?: boolean; run?: unknown };
		}[];
		const entry = entries
			.filter((item) => item.type === "custom" && item.customType === "conductor-mode" && item.data?.owner === sessionId)
			.at(-1);
		return !!entry?.data && (entry.data.enabled === true || entry.data.run !== undefined);
	}

	async function togglePlanMode(ctx: ExtensionContext): Promise<void> {
		if (conductorBlocksPlan(ctx)) {
			if (!planModeEnabled) pi.events.emit("plan-mode:enter-request", ctx.sessionManager.getSessionId());
			if (conductorBlocksPlan(ctx)) {
				ctx.ui.notify("Plan mode cannot start or toggle while Conductor is active or owns an unresolved worker.", "warning");
				return;
			}
		}
		planModeEnabled = !planModeEnabled;
		executionMode = false;
		todoItems = [];
		lastPlanFile = undefined;
		lastPlanBodyHash = undefined;
		executionConfig = undefined;
		executionRoute = undefined;
		reviewConfig = undefined;

		if (planModeEnabled) {
			enablePlanModeTools();
			if (ctx.model) {
				modelBeforePlanMode = {
					provider: ctx.model.provider,
					id: ctx.model.id,
					thinkingLevel: pi.getThinkingLevel(),
				};
			}
			await switchToPlanModel(ctx);
			ctx.ui.notify("Plan mode enabled. Built-in write tools disabled.");
		} else {
			restoreNormalModeTools();
			await restoreModelBeforePlan(ctx);
			ctx.ui.notify("Plan mode disabled. Full access restored.");
		}
		updateStatus(ctx);
		persistState();
	}

	pi.registerCommand("plan", {
		description: "Toggle plan mode (read-only exploration)",
		handler: async (_args, ctx) => togglePlanMode(ctx),
	});

	// Execute the current plan in a fresh session whose only context is the plan file.
	// Also the target of the "Execute in a fresh session" menu option — ctx.newSession is
	// only available on command contexts, so agent_end queues this as a follow-up message.
	pi.registerCommand("plan-exec-fresh", {
		description: "Execute the current plan in a fresh session (clears context)",
		handler: async (_args, ctx) => {
			if (conductorBlocksPlan(ctx)) {
				ctx.ui.notify("Fresh plan execution is unavailable while Conductor is active or owns an unresolved worker.", "warning");
				return;
			}
			if (executionMode) {
				ctx.ui.notify("Already executing the plan.", "info");
				return;
			}
			if (todoItems.length === 0) {
				ctx.ui.notify("No plan to execute — create one in plan mode first (/plan).", "info");
				return;
			}
			if (!lastPlanFile) {
				ctx.ui.notify("Plan isn't saved to disk — fresh-session execution needs the plan file.", "warning");
				return;
			}
			if (!existsSync(lastPlanFile)) {
				ctx.ui.notify(`Plan file no longer exists: ${lastPlanFile}. The current session was kept.`, "warning");
				return;
			}
			if (!lastPlanBodyHash) {
				ctx.ui.notify("This plan has no saved body identity (legacy plan state). Regenerate the plan before fresh-session execution; the current session was kept.", "warning");
				return;
			}
			let savedPlanBodyHash: string;
			try {
				const savedPlanBody = readFileSync(lastPlanFile, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim();
				savedPlanBodyHash = createHash("sha256").update(savedPlanBody).digest("hex");
			} catch (error) {
				ctx.ui.notify(`Could not read the saved plan (${String(error)}). Regenerate the plan before fresh-session execution; the current session was kept.`, "warning");
				return;
			}
			if (savedPlanBodyHash !== lastPlanBodyHash) {
				ctx.ui.notify("The saved plan body no longer matches the current plan. Regenerate the plan before fresh-session execution; the current session was kept.", "warning");
				return;
			}
			// Validate before replacing the session: the fresh instance applies the target from
			// the seeded entry, and an unusable target must not launch execution.
			if (executionConfig && !resolveConfiguredModel(ctx, executionConfig, "Execution")) return;
			if (reviewConfig && !resolveConfiguredModel(ctx, reviewConfig, "Review")) return;

			// Plain data only — captured session-bound objects are stale after replacement.
			const todos = todoItems.map((t) => ({ ...t }));
			const planFile = lastPlanFile;
			const config = executionConfig ? { ...executionConfig } : undefined;
			const reviewConfigForSession = reviewConfig ? { ...reviewConfig } : undefined;
			const reviewLine = reviewModelInstruction();
			const parentSession = ctx.sessionManager.getSessionFile();
			const kickoff = [
				`Execute the plan saved at: ${planFile}`,
				"",
				"Read the plan file first — it has the context, approach, and full step detail. Then execute the steps in order, keeping changes surgical.",
				executionInstructions("inline"),
				...(reviewLine ? [reviewLine] : []),
			].join("\n");

			const result = await ctx.newSession({
				parentSession,
				setup: async (sm) => {
					// Seed execution state so the fresh extension instance's session_start restores
					// todos/progress tracking (plan mode itself stays off in the new session).
					sm.appendCustomEntry("plan-mode", {
						enabled: false,
						todos,
						executing: true,
						lastPlanFile: planFile,
						lastPlanBodyHash,
						executionConfig: config,
						executionRoute: "inline",
						reviewConfig: reviewConfigForSession,
					});
				},
				withSession: async (freshCtx) => {
					await freshCtx.sendUserMessage(kickoff);
				},
			});
			if (result.cancelled) {
				ctx.ui.notify("Fresh-session execute cancelled — staying in plan mode.", "info");
			}
		},
	});

	pi.registerCommand("todos", {
		description: "Show current plan todo list (/todos clear to dismiss)",
		handler: async (args, ctx) => {
			if (args?.trim() === "clear") {
				if (todoItems.length === 0) {
					ctx.ui.notify("No todos to dismiss.", "info");
					return;
				}
				todoItems = [];
				executionMode = false;
				executionRoute = undefined;
				updateStatus(ctx);
				persistState();
				ctx.ui.notify("Plan todos dismissed.", "info");
				return;
			}
			if (todoItems.length === 0) {
				ctx.ui.notify("No todos. Create a plan first with /plan", "info");
				return;
			}
			const list = todoItems.map((item, i) => `${i + 1}. ${item.completed ? "✓" : "○"} ${item.text}`).join("\n");
			ctx.ui.notify(`Plan Progress:\n${list}\n\n(/todos clear to dismiss)`, "info");
		},
	});

	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlanMode(ctx),
	});

	// Block destructive bash commands in plan mode
	pi.on("tool_call", async (event) => {
		if (!planModeEnabled || event.toolName !== "bash") return;

		const command = event.input.command as string;
		if (!isSafeCommand(command)) {
			return {
				block: true,
				reason: `Plan mode: command blocked (not allowlisted). Use /plan to disable plan mode first.\nCommand: ${command}`,
			};
		}
	});

	// Filter out stale plan mode context when not in plan mode
	pi.on("context", async (event) => {
		if (planModeEnabled) return;

		return {
			messages: event.messages.filter((m) => {
				const msg = m as AgentMessage & { customType?: string };
				if (msg.customType === "plan-mode-context") return false;
				if (msg.role !== "user") return true;

				const content = msg.content;
				if (typeof content === "string") {
					return !content.includes("[PLAN MODE ACTIVE]");
				}
				if (Array.isArray(content)) {
					return !content.some(
						(c) => c.type === "text" && (c as TextContent).text?.includes("[PLAN MODE ACTIVE]"),
					);
				}
				return true;
			}),
		};
	});

	// Inject plan/execution context before agent starts
	pi.on("before_agent_start", async () => {
		if (planModeEnabled) {
			return {
				message: {
					customType: "plan-mode-context",
					content: PLAN_MODE_PROMPT,
					display: false,
				},
			};
		}

		if (executionMode && todoItems.length > 0) {
			const remaining = todoItems.filter((t) => !t.completed);
			const todoList = remaining.map((t) => `${t.step}. ${t.text}`).join("\n");
			const planFileLine = lastPlanFile ? `\nFull plan file: ${lastPlanFile}` : "";
			const reviewLine = reviewModelInstruction();
			return {
				message: {
					customType: "plan-execution-context",
					content: `[EXECUTING PLAN - Full tool access enabled]

Remaining steps:
${todoList}

Follow the plan's dependencies. Keep changes surgical — only what each step requires.
${executionInstructions(executionRoute)}${reviewLine ? `\n${reviewLine}` : ""}${planFileLine}`,
					display: false,
				},
			};
		}
	});

	// Track progress after each turn
	pi.on("turn_end", async (event, ctx) => {
		if (!executionMode || todoItems.length === 0) return;
		if (!isAssistantMessage(event.message)) return;

		const text = getCompletionText(event.message);
		if (markCompletedSteps(text, todoItems) > 0) {
			updateStatus(ctx);
		}
		persistState();
	});

	// Handle plan completion and plan mode UI
	pi.on("agent_end", async (event, ctx) => {
		// Check if execution is complete
		if (executionMode && todoItems.length > 0) {
			if (todoItems.every((t) => t.completed)) {
				const completedList = todoItems.map((t) => `~~${t.text}~~`).join("\n");
				pi.sendMessage(
					{ customType: "plan-complete", content: `**Plan Complete!** ✓\n\n${completedList}`, display: true },
					{ triggerTurn: false },
				);
				executionMode = false;
				todoItems = [];
				if (lastPlanFile && (await promptForExecutedPlanFile(ctx, lastPlanFile))) {
					lastPlanFile = undefined; // file deleted — don't persist a stale path
					lastPlanBodyHash = undefined;
				}
				executionRoute = undefined;
				updateStatus(ctx);
				persistState(); // Save cleared state so resume doesn't restore old execution mode
			}
			return;
		}

		if (!planModeEnabled || !ctx.hasUI) return;

		// Extract todos from last assistant message
		const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
		if (lastAssistant) {
			const planText = getTextContent(lastAssistant);
			const extracted = extractTodoItems(planText);
			if (extracted.length > 0) {
				todoItems = extracted;
				lastPlanBodyHash = createHash("sha256").update(planText.trim()).digest("hex");
				const lastUser = [...event.messages].reverse().find((m) => m.role === "user");
				const userText = (lastUser && getUserText(lastUser)) || undefined;
				// One file per plan-mode session: any revised plan (the Refine flow or free-form
				// feedback) updates the original file in place. Toggling plan mode resets
				// lastPlanFile, so the next session starts a fresh file.
				if (lastPlanFile) {
					lastPlanFile = writePlanFile(planText, "", ctx.cwd, ctx, lastPlanFile) ?? lastPlanFile;
				} else {
					// Slug from the plan's Title line (the actual work), not the request wording
					const requestText = userText?.startsWith(REFINE_MARKER) ? undefined : userText;
					const slugSource = extractPlanTitle(planText) || requestText || extracted[0]?.text || "plan";
					lastPlanFile = writePlanFile(planText, slugSource, ctx.cwd, ctx) ?? lastPlanFile;
				}
			}
		}

		if (todoItems.length === 0) return;
		persistState();

		let choice = await selectPlanAction(ctx, executionLabel(), reviewLabel());
		// Configuring a target is a menu round-trip: persist and re-open so the user can see
		// the new target and pick an action in the same flow.
		while (choice === CONFIGURE_EXECUTION_ACTION || choice === CONFIGURE_REVIEW_ACTION) {
			if (choice === CONFIGURE_EXECUTION_ACTION) await configureExecution(ctx);
			else await configureReview(ctx);
			persistState();
			choice = await selectPlanAction(ctx, executionLabel(), reviewLabel());
		}

		if (choice?.startsWith("Execute in a fresh")) {
			// The fresh session operates off the plan file alone — require it to exist on disk.
			if (!lastPlanFile) {
				ctx.ui.notify("Plan isn't saved to disk — fresh-session execution needs the plan file.", "warning");
				return;
			}
			// expandPromptTemplates: true is required — sendUserMessage defaults it to false, and
			// pi only dispatches extension commands (like /plan-exec-fresh) when it's set.
			// Without it the command text is delivered to the model as a plain user message.
			pi.sendUserMessage("/plan-exec-fresh", { deliverAs: "followUp", expandPromptTemplates: true });
			return;
		}

		if (choice === EXECUTE_DELEGATED_ACTION || choice === EXECUTE_INLINE_ACTION) {
			const firstTodoItem = todoItems[0];
			if (!firstTodoItem) return;
			// Apply the targets first: an unusable one leaves the user in plan mode (menu
			// still available) instead of executing on an unintended model.
			if (reviewConfig && !resolveConfiguredModel(ctx, reviewConfig, "Review")) return;
			executionRoute = choice === EXECUTE_DELEGATED_ACTION ? "delegated" : "inline";
			if (!(await applyExecutionConfig(ctx))) {
				executionRoute = undefined;
				return;
			}

			planModeEnabled = false;
			executionMode = true;
			restoreNormalModeTools();
			if (executionRoute === "delegated") enableDelegationTools();
			updateStatus(ctx);
			persistState();

			const remainingList = todoItems.map((t) => `${t.step}. ${t.text}`).join("\n");
			const planFileLine = lastPlanFile ? `\nFull plan file: ${lastPlanFile}` : "";
			const reviewLine = reviewModelInstruction();
			const execMessage = `Execute the plan.

Remaining steps:
${remainingList}

Start with: ${firstTodoItem.text}
${executionInstructions(executionRoute)}${reviewLine ? `\n${reviewLine}` : ""}${planFileLine}`;
			pi.sendMessage(
				{ customType: "plan-mode-execute", content: execMessage, display: true },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else if (choice === "Refine the plan") {
			const refinement = await ctx.ui.editor("Refine the plan:", "");
			if (refinement?.trim()) {
				// One self-contained message: a bare checklist delivered on its own reads as
				// "approved, execute" (and followUp-triggered runs get no fresh [PLAN MODE
				// ACTIVE] injection), so the refine instruction must carry the context.
				pi.sendUserMessage(
					[
						REFINE_MARKER,
						"The user reviewed the plan and wants changes. You are STILL in plan mode:",
						"do not execute any steps and do not call edit/write tools - produce a revised plan only.",
						"",
						"Feedback:",
						refinement.trim(),
						"",
						'Respond with the complete revised plan in the same output format (Title, Context, Approach, Multi-Agent Team Structure, Plan, Verification, Files touched) — update the Title line if the scope changed.',
					].join("\n"),
					{ deliverAs: "followUp" },
				);
			}
		}
	});

	function transitionToolsBaseline(entries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>): string[] | undefined {
		const planIndexes = entries.flatMap((entry, index) => entry.type === "custom" && entry.customType === "plan-mode" ? [index] : []);
		const latestIndex = planIndexes.at(-1);
		const previousIndex = planIndexes.at(-2);
		if (latestIndex === undefined || previousIndex === undefined) return undefined;
		const latest = entries[latestIndex];
		const previous = entries[previousIndex];
		const latestState = latest?.type === "custom" ? latest.data as PlanModeState | undefined : undefined;
		const previousState = previous?.type === "custom" ? previous.data as PlanModeState | undefined : undefined;
		if (!latestState || latestState.enabled !== false || (latestState.executing !== true && latestState.executing !== false)) return undefined;
		if (!previousState || previousState.enabled !== true) return undefined;
		const lastToolDeclaration = entries.findLastIndex((entry) => entry.type === "message" && "message" in entry && entry.message.role === "system" && (entry.message.toolsAdded?.length || entry.message.toolsRemoved?.length));
		if (latestIndex <= lastToolDeclaration || !previousState.toolsBeforePlanMode) return undefined;
		return [...previousState.toolsBeforePlanMode];
	}

	function hasSystemEntry(entries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>): boolean {
		return entries.some((entry) => entry.type === "message" && "message" in entry && entry.message.role === "system");
	}

	function restoreBranchState(entries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>): PlanModeState | undefined {
		let planIndex = -1;
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type === "custom" && entry.customType === "plan-mode") {
				planIndex = i;
				break;
			}
		}
		const planEntry = entries[planIndex];
		const state = planEntry?.type === "custom" ? planEntry.data as PlanModeState | undefined : undefined;
		planModeEnabled = state?.enabled ?? false;
		todoItems = state?.todos?.map((todo) => ({ ...todo })) ?? [];
		executionMode = state?.executing ?? false;
		toolsBeforePlanMode = state?.toolsBeforePlanMode ? [...state.toolsBeforePlanMode] : undefined;
		lastPlanFile = state?.lastPlanFile;
		lastPlanBodyHash = state?.lastPlanBodyHash;
		modelBeforePlanMode = state?.modelBeforePlanMode ? { ...state.modelBeforePlanMode } : undefined;
		executionConfig = state?.executionConfig ? { ...state.executionConfig } : undefined;
		executionRoute = state?.executionRoute;
		reviewConfig = state?.reviewConfig ? { ...state.reviewConfig } : undefined;

		if (state && executionMode && todoItems.length > 0) {
			const executeIndex = entries.findLastIndex((entry) =>
				(entry.type === "custom_message" || entry.type === "custom") && entry.customType === "plan-mode-execute",
			);
			const completionText = entries.slice(Math.max(planIndex, executeIndex) + 1)
				.flatMap((entry) => entry.type === "message" && isAssistantMessage(entry.message) ? [getCompletionText(entry.message)] : [])
				.join("\n");
			markCompletedSteps(completionText, todoItems);
		}
		return state;
	}

	pi.on("session_start", async (event, ctx) => {
		const entries = ctx.sessionManager.getBranch();
		const planState = restoreBranchState(entries);
		if (event.reason !== "reload" && pi.getFlag("plan") === true && (!planState || planState.enabled === undefined)) planModeEnabled = true;

		if (conductorBlocksPlan(ctx) && (planModeEnabled || executionMode)) {
			planModeEnabled = false;
			executionMode = false;
			ctx.ui.notify("Plan mode and plan execution were not restored because Conductor owns this session or an unresolved worker.", "warning");
			persistState();
		}

		if (planModeEnabled) {
			// Resume/flag-started plan mode: keep the persisted pre-plan model (set only if
			// absent, so a resumed session doesn't clobber the original with the default),
			// then re-apply the plan model — pi.setModel is session-scoped and sessions
			// resume on the default model.
			if (!modelBeforePlanMode && ctx.model) {
				modelBeforePlanMode = {
					provider: ctx.model.provider,
					id: ctx.model.id,
					thinkingLevel: pi.getThinkingLevel(),
				};
			}
			await switchToPlanModel(ctx);
			if (toolsBeforePlanMode === undefined) toolsBeforePlanMode = pi.getActiveTools();
			pi.setActiveTools(getPlanModeTools(pi.getActiveTools()));
		} else {
			// Pi's active list on startup includes explicit launch --tools modifiers; don't
			// override it with an older historical baseline. Tree navigation repairs separately.
			if (executionMode && executionRoute === "delegated") enableDelegationTools();
			if (event.reason === "new" && executionMode && executionConfig) {
			// Fresh-session execute: the replacement session starts on the default model, so
			// apply the per-plan target here (before the kickoff message). Resumes and reloads
			// skip this, so a manual model change mid-execution is respected.
				await applyExecutionConfig(ctx);
			}
		}
		updateStatus(ctx);
		if (planModeEnabled && pi.getFlag("plan") === true && !planState) persistState();
		await cleanupExpiredPlans(ctx);
	});

	pi.on("session_tree", async (event, ctx) => {
		const entries = ctx.sessionManager.getBranch();
		const wasPlanActive = planModeEnabled;
		const outgoingBaseline = toolsBeforePlanMode ? [...toolsBeforePlanMode] : undefined;
		const outgoingBranch = event.oldLeafId ? ctx.sessionManager.getBranch(event.oldLeafId) : [];
		const emptyDestination = entries.length === 0 || !hasSystemEntry(entries);
		const transitionBaseline = transitionToolsBaseline(entries);
		const emptyBranchBaseline = emptyDestination
			? transitionToolsBaseline(outgoingBranch) ?? (wasPlanActive ? outgoingBaseline : undefined)
			: undefined;
		restoreBranchState(entries);
		if (conductorBlocksPlan(ctx) && (planModeEnabled || executionMode)) {
			planModeEnabled = false;
			executionMode = false;
		}
		if (planModeEnabled) {
			if (toolsBeforePlanMode === undefined) toolsBeforePlanMode = pi.getActiveTools();
			pi.setActiveTools(getPlanModeTools(pi.getActiveTools()));
		} else {
			if (!conductorBlocksPlan(ctx) && (transitionBaseline || emptyBranchBaseline)) {
				pi.setActiveTools(transitionBaseline ?? emptyBranchBaseline!);
			}
			if (executionMode && executionRoute === "delegated") enableDelegationTools();
		}
		updateStatus(ctx);
	});
}
