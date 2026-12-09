import { afterAll, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBus } from "../extensions/side-panel/bus.ts";

interface FakeModel {
	provider: string;
	id: string;
	reasoning?: boolean;
	levels?: string[];
}

const plansRoot = mkdtempSync(join(tmpdir(), "plan-mode-test-"));
mkdirSync(join(plansRoot, "memory", "agent", ".plans"), { recursive: true });
process.env.PI_AGENT_STORE = plansRoot;

mock.module("@earendil-works/pi-tui", () => ({
	Key: { ctrlAlt: (key: string) => `ctrl-alt-${key}`, ctrlShift: (key: string) => `ctrl-shift-${key}` },
	isKeyRelease: () => false,
	matchesKey: () => false,
	truncateToWidth: (text: string, width: number) => text.slice(0, width),
	visibleWidth: (text: string) => text.length,
	wrapTextWithAnsi: (text: string) => [text],
	Editor: class {},
	Text: class {},
}));

mock.module("@earendil-works/pi-ai", () => ({
	getSupportedThinkingLevels: (model: FakeModel) =>
		model.levels ?? (model.reasoning ? ["off", "low", "medium", "high"] : ["off"]),
}));

mock.module("typebox", () => ({ Type: new Proxy({}, { get: () => () => ({}) }) }));

const PLAN_TEXT = [
	"Title: Harness plan",
	"",
	"## Plan",
	"1. Do the first thing",
	"2. Do the second thing",
].join("\n");
const planBodyHash = (body: string) => createHash("sha256").update(body.trim()).digest("hex");

const EXECUTE_ACTION = "Execute with subagents (track progress)";
const EXECUTE_INLINE_ACTION = "Execute inline (track progress)";
const CONFIGURE_ACTION = "Configure execution model & thinking";
const CONFIGURE_REVIEW_ACTION = "Configure review model & thinking";
const STAY_ACTION = "Stay in plan mode";
const RESET_LABEL = "(reset to worker defaults / pre-plan model inline / session default fresh)";
const REVIEW_RESET_LABEL = "(reset to agent defaults)";
const REVIEW_LINE = 'model "p/exec:high"';

const planModel: FakeModel = { provider: "p", id: "planner", reasoning: true };
const prePlanModel: FakeModel = { provider: "p", id: "pre-plan", reasoning: true };
const execModel: FakeModel = { provider: "p", id: "exec", reasoning: true };
const noThinkingModel: FakeModel = { provider: "p", id: "plain", levels: ["off"] };

interface Harness {
	commands: Map<string, (args: string | undefined, ctx: unknown) => Promise<void>>;
	handlers: Map<string, ((event: unknown, ctx: unknown) => Promise<unknown>)[]>;
	entries: { type: string; customType?: string; data?: Record<string, unknown>; message?: unknown }[];
	sentMessages: { customType?: string; content?: string }[];
	sentUserMessages: { content: unknown; options?: Record<string, unknown> }[];
	events: string[];
	emittedEvents: { channel: string; value: unknown }[];
	onEvent: (channel: string, handler: (value: unknown) => void) => void;
	activeTools: string[];
	setModelResult: boolean;
	thinkingLevel: string;
	setPlanFlag: (enabled: boolean) => void;
}

async function loadExtension(labelSchema: boolean | null = true): Promise<Harness> {
	const commands = new Map<string, (args: string | undefined, ctx: unknown) => Promise<void>>();
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<unknown>)[]>();
	const entries: Harness["entries"] = [];
	const sentMessages: Harness["sentMessages"] = [];
	const sentUserMessages: Harness["sentUserMessages"] = [];
	const events: string[] = [];
	const emittedEvents: { channel: string; value: unknown }[] = [];
	const eventListeners = new Map<string, ((value: unknown) => void)[]>();
	const flags = new Set<string>();
	let planFlag = false;
	const harness: Harness = {
		commands,
		handlers,
		entries,
		sentMessages,
		sentUserMessages,
		events,
		emittedEvents,
		onEvent: (channel, handler) => eventListeners.set(channel, [...(eventListeners.get(channel) ?? []), handler]),
		activeTools: ["read", "bash", "edit", "write"],
		setModelResult: true,
		thinkingLevel: "medium",
		setPlanFlag: (enabled) => { planFlag = enabled; },
	};

	const pi = {
		events: {
			on: (channel: string, handler: (value: unknown) => void) => {
				eventListeners.set(channel, [...(eventListeners.get(channel) ?? []), handler]);
				return () => {};
			},
			emit: (channel: string, value: unknown) => {
				emittedEvents.push({ channel, value });
				eventListeners.get(channel)?.forEach((handler) => handler(value));
			},
		},
		registerTool: () => {},
		registerFlag: (name: string) => { flags.add(name); },
		registerShortcut: () => {},
		registerCommand: (name: string, def: { handler: Harness["commands"] extends Map<string, infer H> ? H : never }) => {
			commands.set(name, def.handler);
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		getFlag: (name: string) => flags.has(name) ? planFlag : undefined,
		getAllTools: () => [
			{ name: "subagent", parameters: labelSchema === null ? undefined : { properties: labelSchema ? { label: {} } : {} } },
			{ name: "subagent_supervisor" },
		],
		getActiveTools: () => [...harness.activeTools],
		setActiveTools: (names: string[]) => {
			harness.activeTools = [...names];
		},
		setModel: async (model: FakeModel) => {
			events.push(`setModel:${model.provider}/${model.id}`);
			return harness.setModelResult;
		},
		getThinkingLevel: () => harness.thinkingLevel,
		setThinkingLevel: (level: string) => {
			harness.thinkingLevel = level;
			events.push(`setThinking:${level}`);
		},
		appendEntry: (customType: string, data: Record<string, unknown>) => {
			entries.push({ type: "custom", customType, data });
		},
		sendMessage: (message: { customType?: string }) => {
			sentMessages.push(message);
		},
		sendUserMessage: (content: unknown, options?: Record<string, unknown>) => {
			sentUserMessages.push({ content, options });
		},
	};

	const factory = (await import("../extensions/plan-mode/index.ts")).default;
	factory(pi as never);
	return harness;
}

interface CtxOptions {
	models?: FakeModel[];
	availableModels?: FakeModel[];
	currentModel?: FakeModel;
	entries?: Harness["entries"];
	branch?: Harness["entries"];
	selects?: (string | undefined)[];
	editor?: string | undefined;
	scopedModels?: { model: FakeModel }[];
}

function makeCtx(options: CtxOptions = {}) {
	const models = options.models ?? [planModel, prePlanModel, execModel, noThinkingModel];
	const selects = [...(options.selects ?? [])];
	const selectCalls: { title: string; options: string[] }[] = [];
	const notifications: { message: string; type?: string }[] = [];
	const defaultEntries = options.entries ?? [];

	const ui = {
		theme: {
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
			strikethrough: (text: string) => text,
		},
		select: async (title: string, options: string[]) => {
			selectCalls.push({ title, options });
			return selects.shift();
		},
		notify: (message: string, type?: string) => {
			notifications.push({ message, type });
		},
		editor: async () => options.editor,
		custom: async () => undefined,
		setStatus: () => {},
		setWidget: () => {},
	};

	return {
		ui,
		mode: "tui",
		hasUI: true,
		cwd: plansRoot,
		sessionManager: { getEntries: () => defaultEntries, getBranch: () => options.branch ?? defaultEntries, getSessionFile: () => "/tmp/session.jsonl", getSessionId: () => "test-session" },
		modelRegistry: {
			find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
			getAvailable: () => options.availableModels ?? models,
		},
		model: options.currentModel ?? prePlanModel,
		scopedModels: options.scopedModels ?? [],
		isIdle: () => true,
		isProjectTrusted: () => true,
		signal: undefined,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
		selectCalls,
		notifications,
	};
}

type Ctx = ReturnType<typeof makeCtx>;

async function runAgentEnd(
	h: Harness,
	ctx: Ctx,
	content: unknown[] = [{ type: "text", text: PLAN_TEXT }],
): Promise<void> {
	const handler = h.handlers.get("agent_end")?.[0];
	if (!handler) throw new Error("agent_end handler not registered");
	await handler({ messages: [{ role: "assistant", content }] }, ctx);
}

async function runTurnEnd(h: Harness, ctx: Ctx, content: unknown[]): Promise<void> {
	const handler = h.handlers.get("turn_end")?.[0];
	if (!handler) throw new Error("turn_end handler not registered");
	await handler({ message: { role: "assistant", content } }, ctx);
}

function executionEntries(todos: { step: number; text: string; completed: boolean }[]): Harness["entries"] {
	return [{ type: "custom", customType: "plan-mode", data: { enabled: false, todos, executing: true } }];
}

async function runSessionStart(h: Harness, ctx: Ctx, reason: string): Promise<void> {
	const handler = h.handlers.get("session_start")?.[0];
	if (!handler) throw new Error("session_start handler not registered");
	await handler({ type: "session_start", reason }, ctx);
}

async function runBeforeAgentStart(h: Harness): Promise<{ message?: { customType?: string; content?: string } } | undefined> {
	const handler = h.handlers.get("before_agent_start")?.[0];
	if (!handler) throw new Error("before_agent_start handler not registered");
	return (await handler({}, undefined)) as { message?: { customType?: string; content?: string } } | undefined;
}

async function enterPlanMode(h: Harness, ctx: Ctx): Promise<void> {
	const handler = h.commands.get("plan");
	if (!handler) throw new Error("/plan command not registered");
	await handler(undefined, ctx);
}

function lastEntry(h: Harness): Record<string, unknown> {
	const data = h.entries.at(-1)?.data;
	if (!data) throw new Error("no plan-mode entry persisted");
	return data;
}

afterAll(() => {
	rmSync(plansRoot, { recursive: true, force: true });
	delete process.env.PI_AGENT_STORE;
});

describe("execution target persistence", () => {
	test("restores divergent branch plans and markers across resume and A-B-empty-A navigation", async () => {
		const planEntry = (enabled: boolean, todos: { step: number; text: string; completed: boolean }[]) =>
			({ type: "custom", customType: "plan-mode", data: { enabled, executing: true, todos } }) as Harness["entries"][number];
		const branchA: Harness["entries"] = [
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "[DONE:2]" }] } },
			planEntry(false, [{ step: 1, text: "A one", completed: false }, { step: 2, text: "A two", completed: false }]),
			{ type: "custom_message", customType: "plan-mode-execute", content: "execute" },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "[DONE:1]" }] } },
		];
		const branchB: Harness["entries"] = [
			planEntry(false, [{ step: 3, text: "B three", completed: false }, { step: 4, text: "B four", completed: false }]),
			{ type: "custom_message", customType: "plan-mode-execute", content: "execute" },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "[DONE:4]" }] } },
		];
		const abandoned: Harness["entries"] = [
			planEntry(false, [{ step: 9, text: "Abandoned", completed: false }]),
			{ type: "custom_message", customType: "plan-mode-execute", content: "execute" },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "[DONE:9]" }] } },
		];
		const noPlan: Harness["entries"] = [];
		const h = await loadExtension();
		const ctx = makeCtx({ entries: abandoned, branch: branchA });
		let selected = branchA;
		ctx.sessionManager.getBranch = () => selected;
		await runSessionStart(h, ctx, "resume");
		expect(getBus().todos?.items.map((todo) => todo.completed)).toEqual([true, false]);
		expect(branchA[1]?.data?.todos).toEqual([{ step: 1, text: "A one", completed: false }, { step: 2, text: "A two", completed: false }]);
		selected = branchB;
		await h.handlers.get("session_tree")?.[0]?.({}, ctx);
		expect(getBus().todos?.items.map((todo) => todo.completed)).toEqual([false, true]);
		expect(branchB[0]?.data?.todos).toEqual([{ step: 3, text: "B three", completed: false }, { step: 4, text: "B four", completed: false }]);
		selected = noPlan;
		h.activeTools = ["read", "bash", "grep", "system-destination-tool"];
		await h.handlers.get("session_tree")?.[0]?.({}, ctx);
		expect(h.activeTools).toEqual(["read", "bash", "grep", "system-destination-tool"]);
		expect(getBus().todos).toBeNull();
		expect(await h.handlers.get("before_agent_start")?.[0]?.({ systemPromptOptions: { sections: {} } }, ctx)).toBeUndefined();
		selected = branchA;
		await h.handlers.get("session_tree")?.[0]?.({}, ctx);
		expect(getBus().todos?.items.map((todo) => todo.completed)).toEqual([true, false]);
	});

	test("startup filters Pi-replayed tools while keeping the saved exit baseline", async () => {
		const h = await loadExtension();
		h.activeTools = ["read", "bash", "pi-added-tool"];
		const ctx = makeCtx({ entries: [{ type: "custom", customType: "plan-mode", data: {
			enabled: true,
			toolsBeforePlanMode: ["read", "bash", "edit", "write"],
		} }] });
		const modelBefore = ctx.model;
		await runSessionStart(h, ctx, "resume");
		expect(h.activeTools).toContain("pi-added-tool");
		expect(h.activeTools).toContain("read");
		expect(h.activeTools).not.toContain("edit");
		expect(h.activeTools).not.toContain("write");
		expect(ctx.model).toBe(modelBefore);
	});

	test("preserves a replayed tool loadout declared after the plan transition", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ branch: [{ type: "custom", customType: "plan-mode", data: {
			enabled: true,
			toolsBeforePlanMode: ["read", "bash", "edit", "write"],
		} }] });
		await runSessionStart(h, ctx, "resume");
		const destination: Harness["entries"] = [
			{ type: "custom", customType: "plan-mode", data: { enabled: true, toolsBeforePlanMode: ["read", "bash", "edit", "write"] } },
			{ type: "custom", customType: "plan-mode", data: { enabled: false, toolsBeforePlanMode: ["read", "bash", "edit", "write"] } },
			{ type: "message", message: { role: "system", toolsAdded: [{ name: "read" }, { name: "bash" }, { name: "pi-replayed-tool" }] } },
		];
		h.activeTools = ["read", "bash", "pi-replayed-tool"];
		ctx.sessionManager.getBranch = () => destination;
		await h.handlers.get("session_tree")?.[0]?.({}, ctx);
		expect(h.activeTools).toEqual(["read", "bash", "pi-replayed-tool"]);
	});

	test("restores the prior enabled snapshot baseline for a real inactive execution checkpoint", async () => {
		const h = await loadExtension();
		const entries: Harness["entries"] = [
			{ type: "custom", customType: "plan-mode", data: { enabled: true, toolsBeforePlanMode: ["read", "bash", "edit", "write"] } },
			{ type: "custom", customType: "plan-mode", data: { enabled: false, executing: true, executionRoute: "inline" } },
		];
		const ctx = makeCtx({ branch: entries });
		h.activeTools = ["read", "bash"];
		await runSessionStart(h, ctx, "resume");
		expect(h.activeTools).toEqual(["read", "bash"]);
		h.activeTools = ["read", "bash"];
		await h.handlers.get("session_tree")?.[0]?.({}, ctx);
		expect(h.activeTools).toEqual(["read", "bash", "edit", "write"]);
	});

	test("restores a delegated checkpoint baseline before enabling delegation tools", async () => {
		const h = await loadExtension();
		const destination: Harness["entries"] = [
			{ type: "custom", customType: "plan-mode", data: { enabled: true, toolsBeforePlanMode: ["read", "bash", "edit", "write"] } },
			{ type: "custom", customType: "plan-mode", data: { enabled: false, executing: true, executionRoute: "delegated" } },
		];
		const ctx = makeCtx({ branch: destination });
		h.activeTools = ["read", "bash"];
		await h.handlers.get("session_tree")?.[0]?.({}, ctx);
		expect(h.activeTools).toContain("edit");
		expect(h.activeTools).toContain("write");
		expect(h.activeTools).toContain("subagent");
		expect(h.activeTools).toContain("subagent_supervisor");
	});

	test("leaving plan for a branch with no plan or system entries restores the outgoing baseline", async () => {
		const h = await loadExtension();
		const outgoing: Harness["entries"] = [{ type: "custom", customType: "plan-mode", data: { enabled: true, toolsBeforePlanMode: ["read", "bash", "edit", "write"] } }];
		const ctx = makeCtx({ branch: outgoing });
		await runSessionStart(h, ctx, "resume");
		h.activeTools = ["read", "bash"];
		ctx.sessionManager.getBranch = (fromId?: string) => fromId === "outgoing" ? outgoing : [];
		await h.handlers.get("session_tree")?.[0]?.({ oldLeafId: "outgoing" }, ctx);
		expect(h.activeTools).toEqual(["read", "bash", "edit", "write"]);
		expect(getBus().todos).toBeNull();
	});
	test("--plan startup persists initial state for same-session mode interlocks", async () => {
		const h = await loadExtension();
		h.setPlanFlag(true);
		const ctx = makeCtx();
		await runSessionStart(h, ctx, "new");
		expect(lastEntry(h).enabled).toBe(true);
		expect(h.activeTools).not.toContain("edit");
	});

	test("session-wide unresolved Conductor ownership blocks selected-branch plan restore and toggle", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: [{ type: "custom", customType: "conductor-mode", data: { enabled: false, owner: "test-session", run: { status: "unknown" } } }],
			branch: [{ type: "custom", customType: "plan-mode", data: { enabled: true } }],
		});
		await runSessionStart(h, ctx, "resume");
		expect(lastEntry(h).enabled).toBe(false);
		expect(h.activeTools).toEqual(["read", "bash", "edit", "write"]);
		await enterPlanMode(h, ctx);
		expect(lastEntry(h).enabled).toBe(false);
		expect(h.emittedEvents).toEqual([{ channel: "plan-mode:enter-request", value: "test-session" }]);
		expect(ctx.notifications.some((notification) => notification.message.includes("Conductor owns"))).toBe(true);
	});

	test("Conductor startup wins over same-session --plan before model or tool changes", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ entries: [
			{ type: "custom", customType: "conductor-mode", data: { enabled: true, owner: "test-session" } },
			{ type: "custom", customType: "plan-mode", data: { enabled: true, executing: true } },
		] });
		await runSessionStart(h, ctx, "resume");
		expect(h.events).toEqual([]);
		expect(h.activeTools).toEqual(["read", "bash", "edit", "write"]);
		expect(ctx.notifications.some((notification) => notification.message.includes("Conductor owns"))).toBe(true);
	});

	test("ignores Conductor state owned by a different session", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ entries: [{ type: "custom", customType: "conductor-mode", data: { enabled: true, owner: "other-session" } }] });
		await enterPlanMode(h, ctx);
		expect(h.activeTools).not.toContain("edit");
		expect(ctx.notifications.some((notification) => notification.message.includes("Plan mode enabled"))).toBe(true);
	});

	test("requests an idle Conductor handoff and enters Plan after its marker is disabled", async () => {
		const entry = { type: "custom", customType: "conductor-mode", data: { enabled: true, owner: "test-session" } };
		const h = await loadExtension();
		const ctx = makeCtx({ entries: [entry] });
		h.onEvent("plan-mode:enter-request", (sessionId) => {
			expect(sessionId).toBe("test-session");
			entry.data.enabled = false;
		});
		await enterPlanMode(h, ctx);
		expect(h.emittedEvents).toEqual([{ channel: "plan-mode:enter-request", value: "test-session" }]);
		expect(h.activeTools).not.toContain("edit");
	});

	test("remains blocked when the Conductor handoff is unresolved or unavailable", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ entries: [{ type: "custom", customType: "conductor-mode", data: { enabled: true, owner: "test-session" } }] });
		await enterPlanMode(h, ctx);
		expect(h.emittedEvents).toEqual([{ channel: "plan-mode:enter-request", value: "test-session" }]);
		expect(ctx.notifications.some((notification) => notification.message.includes("Conductor is active"))).toBe(true);
	});

	test("offers delegated execution first and an explicit inline action", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [STAY_ACTION] });
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(ctx.selectCalls[0]?.options.slice(0, 3)).toEqual([
			EXECUTE_ACTION,
			EXECUTE_INLINE_ACTION,
			"Execute in a fresh session (clear context)",
		]);
	});

	test("applies the configured model and thinking level when executing inline", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/exec", "high", EXECUTE_INLINE_ACTION] });
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual(["setModel:p/exec", "setThinking:high"]);
		expect(h.sentMessages.at(-1)?.customType).toBe("plan-mode-execute");
		expect(lastEntry(h).executionRoute).toBe("inline");
		expect(lastEntry(h).enabled).toBe(false);
		expect(lastEntry(h).executing).toBe(true);
		expect(lastEntry(h).executionConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });
		const inlineContext = await runBeforeAgentStart(h);
		expect(inlineContext?.message?.content).toContain("Inline implementation:");
		expect(inlineContext?.message?.content).not.toContain("purpose-first label");
	});

	test("delegation restores the parent model and thinking while routing the target to workers", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/exec", "high", EXECUTE_ACTION] });
		await enterPlanMode(h, ctx);
		expect(lastEntry(h).modelBeforePlanMode).toEqual({
			provider: "p",
			id: "pre-plan",
			thinkingLevel: "medium",
		});
		ctx.model = planModel;
		h.thinkingLevel = "low";

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual(["setModel:p/pre-plan", "setThinking:medium"]);
		expect(h.events).not.toContain("setModel:p/exec");
		expect(h.activeTools).toEqual(["read", "bash", "edit", "write", "subagent", "subagent_supervisor"]);
		expect(lastEntry(h).executionRoute).toBe("delegated");
		expect(h.sentMessages.at(-1)?.content).toContain('model parameter to "p/exec:high"');
		expect(h.sentMessages.at(-1)?.content).toContain("Do not apply this target to the parent session");
		const runningContext = await runBeforeAgentStart(h);
		expect(runningContext?.message?.content).toContain("native subagent tool");
		expect(runningContext?.message?.content).toContain("short purpose-first label that includes the plan step number");
		expect(runningContext?.message?.content).toContain("label each runs.all child the same way using its existing label property");
		expect(runningContext?.message?.content).toContain('runs.all workflow with agent "plan-patch-worker", worktree: false');
		expect(runningContext?.message?.content).toContain("git apply --check --recount");
		expect(runningContext?.message?.content).toContain("Apply one patch at a time");
		expect(runningContext?.message?.content).toContain('contact_supervisor({ reason: "progress_update"');

		const resumed = await loadExtension();
		const resumedCtx = makeCtx({ entries: h.entries });
		await runSessionStart(resumed, resumedCtx, "resume");
		const resumedContext = await runBeforeAgentStart(resumed);
		expect(resumedContext?.message?.content).toContain("Delegated implementation");
		expect(resumedContext?.message?.content).toContain('model parameter to "p/exec:high"');
	});

	test.each([false, null])("omits label guidance for old or missing subagent schemas (%s)", async (schema) => {
		const h = await loadExtension(schema);
		const entries = executionEntries([{ step: 2, text: "Fix checkout", completed: false }]);
		entries[0]!.data!.executionRoute = "delegated";
		const ctx = makeCtx({ entries });
		await runSessionStart(h, ctx, "resume");
		const content = (await runBeforeAgentStart(h))?.message?.content ?? "";
		expect(content).toContain("Delegated implementation:");
		expect(content).not.toContain("purpose-first label");
	});

	test.each([true, false])("does not launch if the parent model cannot be restored (missing=%s)", async (missing) => {
		const h = await loadExtension();
		const ctx = makeCtx({
			models: missing ? [planModel, execModel] : [planModel, prePlanModel, execModel],
			selects: [EXECUTE_ACTION],
		});
		await enterPlanMode(h, ctx);
		ctx.model = planModel;
		h.setModelResult = false;

		await runAgentEnd(h, ctx);

		expect(h.sentMessages).toEqual([]);
		expect(lastEntry(h).enabled).toBe(true);
		expect(lastEntry(h).executionRoute).toBeUndefined();
		expect(lastEntry(h).modelBeforePlanMode).toEqual({ provider: "p", id: "pre-plan", thinkingLevel: "medium" });
		expect(ctx.notifications.some((n) => n.type === "warning" && n.message.includes("choose inline execution"))).toBe(true);
	});

	test("toggling plan mode off does not suggest another execution route on failed restore", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ models: [planModel] });
		await enterPlanMode(h, ctx);
		ctx.model = planModel;

		await enterPlanMode(h, ctx);

		const warning = ctx.notifications.find((n) => n.message.startsWith("Pre-plan model not found"));
		expect(warning?.message).not.toContain("inline execution");
		expect(warning?.type).toBe("warning");
		expect(lastEntry(h).enabled).toBe(false);
	});

	test("uses the pre-plan model when no target is configured", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [EXECUTE_ACTION] });
		await enterPlanMode(h, ctx);
		ctx.model = planModel; // the planning model is active by the time the plan is ready

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual(["setModel:p/pre-plan", "setThinking:medium"]);
		expect(h.sentMessages.at(-1)?.customType).toBe("plan-mode-execute");
		expect(lastEntry(h).executionRoute).toBe("delegated");
	});

	test("carries the target through a resume and still executes with it", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: true,
					todos: [],
					executing: false,
					modelBeforePlanMode: { provider: "p", id: "pre-plan" },
					executionConfig: { provider: "p", id: "exec", thinkingLevel: "low" },
				},
			},
		];
		const ctx = makeCtx({ entries, selects: [EXECUTE_INLINE_ACTION] });
		await runSessionStart(h, ctx, "resume");

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual(["setModel:p/exec", "setThinking:low"]);
	});

	test("keeps route-absent in-flight sessions on the legacy execution instructions", async () => {
		const h = await loadExtension();
		const entries = executionEntries([{ step: 1, text: "Do the first thing", completed: false }]);
		const ctx = makeCtx({ entries });
		await runSessionStart(h, ctx, "resume");

		const context = await runBeforeAgentStart(h);

		expect(entries.at(-1)?.data?.executionRoute).toBeUndefined();
		expect(context?.message?.content).toContain("Follow the plan's Multi-Agent Team Structure section");
		expect(context?.message?.content).not.toContain("Delegated implementation:");
		expect(context?.message?.content).not.toContain("Inline implementation:");
	});

	test("tolerates older entries without an execution config", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: { enabled: true, todos: [], executing: false, modelBeforePlanMode: { provider: "p", id: "pre-plan" } },
			},
		];
		const ctx = makeCtx({ entries, selects: [EXECUTE_ACTION], currentModel: planModel });
		await runSessionStart(h, ctx, "resume");

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual(["setModel:p/pre-plan"]);
	});

	test("clears the target when plan mode is toggled off", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/exec", "high", STAY_ACTION] });
		await enterPlanMode(h, ctx);
		await runAgentEnd(h, ctx);
		expect(lastEntry(h).executionConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });

		await enterPlanMode(h, ctx);

		expect(lastEntry(h).executionConfig).toBeUndefined();
	});
});

describe("configure flow", () => {
	test("commits model and level only after both dialogs, leaving the planning model alone", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/exec", "high", STAY_ACTION] });
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual([]);
		expect(lastEntry(h).executionConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });
		expect(ctx.selectCalls.at(-1)?.title).toContain("p/exec @ high");
	});

	test("offers only the thinking levels the chosen model supports", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/plain", "off", STAY_ACTION] });
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		const levelDialog = ctx.selectCalls.find((call) => call.title.startsWith("Thinking level"));
		expect(levelDialog?.options).toEqual(["off"]);
		expect(lastEntry(h).executionConfig).toEqual({ provider: "p", id: "plain", thinkingLevel: "off" });
	});

	test("cancelling the thinking dialog keeps the previous target", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			selects: [CONFIGURE_ACTION, "p/exec", "high", CONFIGURE_ACTION, "p/plain", undefined, STAY_ACTION],
		});
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(lastEntry(h).executionConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });
	});

	test("cancelling the model dialog keeps the previous target", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, undefined, EXECUTE_ACTION] });
		await enterPlanMode(h, ctx);
		ctx.model = planModel;

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual(["setModel:p/pre-plan", "setThinking:medium"]);
	});

	test("reset clears the target", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/exec", "high", CONFIGURE_ACTION, RESET_LABEL, STAY_ACTION] });
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(lastEntry(h).executionConfig).toBeUndefined();
		expect(ctx.selectCalls.at(-1)?.title).toContain("pre-plan model");
	});
});

describe("unusable targets", () => {
	test("does not execute when the configured model is gone", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: true,
					todos: [],
					executing: false,
					executionConfig: { provider: "p", id: "deleted", thinkingLevel: "high" },
				},
			},
		];
		const ctx = makeCtx({ entries, selects: [EXECUTE_ACTION] });
		await runSessionStart(h, ctx, "resume");

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual([]);
		expect(h.sentMessages).toEqual([]);
		expect(lastEntry(h).enabled).toBe(true);
		expect(ctx.notifications.some((n) => n.message.includes("Execution model not found"))).toBe(true);
	});

	test("does not execute when the model has no usable credentials", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: true,
					todos: [],
					executing: false,
					executionConfig: { provider: "p", id: "exec", thinkingLevel: "high" },
				},
			},
		];
		// Registered but not selectable: find() resolves it, getAvailable() does not.
		const ctx = makeCtx({ entries, selects: [EXECUTE_ACTION], availableModels: [planModel, prePlanModel] });
		await runSessionStart(h, ctx, "resume");

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual([]);
		expect(h.sentMessages).toEqual([]);
		expect(lastEntry(h).enabled).toBe(true);
		expect(ctx.notifications.some((n) => n.message.includes("unavailable"))).toBe(true);
	});

	test("does not execute when the saved thinking level is unsupported", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: true,
					todos: [],
					executing: false,
					executionConfig: { provider: "p", id: "plain", thinkingLevel: "high" },
				},
			},
		];
		const ctx = makeCtx({ entries, selects: [EXECUTE_ACTION] });
		await runSessionStart(h, ctx, "resume");

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual([]);
		expect(h.sentMessages).toEqual([]);
		expect(ctx.notifications.some((n) => n.message.includes("no longer supports thinking level"))).toBe(true);
	});

	test("stays in plan mode when the model switch fails", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/exec", "high", EXECUTE_INLINE_ACTION] });
		await enterPlanMode(h, ctx);
		h.setModelResult = false;

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual(["setModel:p/exec"]);
		expect(h.sentMessages).toEqual([]);
		expect(lastEntry(h).enabled).toBe(true);
	});

	test("does not execute when the review model is gone, even with a valid execution target", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: true,
					todos: [],
					executing: false,
					executionConfig: { provider: "p", id: "exec", thinkingLevel: "high" },
					reviewConfig: { provider: "p", id: "deleted", thinkingLevel: "high" },
				},
			},
		];
		const ctx = makeCtx({ entries, selects: [EXECUTE_ACTION] });
		await runSessionStart(h, ctx, "resume");

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual([]);
		expect(h.sentMessages).toEqual([]);
		expect(lastEntry(h).enabled).toBe(true);
		expect(ctx.notifications.some((n) => n.message.includes("Review model not found"))).toBe(true);
	});
});

describe("fresh-session execution", () => {
	test("refuses fresh execution while Conductor owns the session", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ entries: [{ type: "custom", customType: "conductor-mode", data: { enabled: true, owner: "test-session" } }] });
		await runSessionStart(h, ctx, "resume");
		const handler = h.commands.get("plan-exec-fresh");
		if (!handler) throw new Error("/plan-exec-fresh command not registered");
		await handler(undefined, ctx);
		expect(ctx.notifications.some((notification) => notification.message.includes("Fresh plan execution is unavailable"))).toBe(true);
	});
	async function runFreshExecute(h: Harness, ctx: Ctx) {
		const entry = ctx.sessionManager.getEntries().at(-1);
		const planFile = entry?.type === "custom" ? (entry.data as { lastPlanFile?: string } | undefined)?.lastPlanFile : undefined;
		if (typeof planFile === "string") writeFileSync(planFile, `---\ncreated: fixture\n---\n\n${PLAN_TEXT}\n`);
		const branch = ctx.sessionManager.getBranch();
		const snapshotIndex = branch.findLastIndex((item) => item.type === "custom" && item.customType === "plan-mode");
		const planMessage = { type: "message", message: { role: "assistant", content: [{ type: "text", text: PLAN_TEXT }] } } as Harness["entries"][number];
		if (snapshotIndex >= 0) branch.splice(snapshotIndex, 0, planMessage);
		else {
			branch.push(planMessage);
			branch.push({ type: "custom", customType: "plan-mode", data: entry?.type === "custom" ? entry.data as Record<string, unknown> : {} });
		}
		const handler = h.commands.get("plan-exec-fresh");
		if (!handler) throw new Error("/plan-exec-fresh command not registered");
		await handler(undefined, ctx);
	}

	function makeFreshCtx(base: Ctx, seeded: Harness["entries"], kickoff: string[]) {
		return Object.assign(base, {
			newSession: async (options: {
				setup?: (sm: { appendCustomEntry: (type: string, data: Record<string, unknown>) => void }) => Promise<void>;
				withSession?: (freshCtx: { sendUserMessage: (content: unknown) => Promise<void> }) => Promise<void>;
			}) => {
				await options.setup?.({
					appendCustomEntry: (customType, data) => {
						seeded.push({ type: "custom", customType, data });
					},
				});
				await options.withSession?.({
					sendUserMessage: async (content) => {
						kickoff.push(String(content));
					},
				});
				return { cancelled: false };
			},
		});
	}

	test("keeps the session when a restored plan file has been deleted", async () => {
		const h = await loadExtension();
		const planFile = join(plansRoot, "deleted-plan.md");
		const entries: Harness["entries"] = [{ type: "custom", customType: "plan-mode", data: {
			enabled: true,
			todos: [{ step: 1, text: "Do the first thing", completed: false }],
			lastPlanFile: planFile,
			lastPlanBodyHash: planBodyHash(PLAN_TEXT),
		} }];
		const ctx = makeCtx({ entries });
		await runSessionStart(h, ctx, "resume");
		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		const freshCtx = makeFreshCtx(ctx, seeded, kickoff);
		await h.commands.get("plan-exec-fresh")?.(undefined, freshCtx);
		expect(seeded).toEqual([]);
		expect(kickoff).toEqual([]);
		expect(ctx.notifications.some((notification) => notification.message.includes("no longer exists"))).toBe(true);
	});

	test("fails closed for legacy plan state without a body identity", async () => {
		const h = await loadExtension();
		const planFile = join(plansRoot, "legacy-plan.md");
		writeFileSync(planFile, `---\ncreated: legacy\n---\n\n${PLAN_TEXT}\n`);
		const ctx = makeCtx({ entries: [{ type: "custom", customType: "plan-mode", data: {
			enabled: true,
			todos: [{ step: 1, text: "Do the first thing", completed: false }],
			lastPlanFile: planFile,
		} }] });
		await runSessionStart(h, ctx, "resume");
		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await h.commands.get("plan-exec-fresh")?.(undefined, makeFreshCtx(ctx, seeded, kickoff));
		expect(seeded).toEqual([]);
		expect(kickoff).toEqual([]);
		expect(ctx.notifications.some((notification) => notification.message.includes("legacy plan state") && notification.message.includes("Regenerate the plan"))).toBe(true);
	});

	test("keeps the session when reading the saved plan fails", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ entries: [{ type: "custom", customType: "plan-mode", data: {
			enabled: true,
			todos: [{ step: 1, text: "Do the first thing", completed: false }],
			lastPlanFile: plansRoot,
			lastPlanBodyHash: planBodyHash(PLAN_TEXT),
		} }] });
		ctx.sessionManager.getBranch().push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: PLAN_TEXT }] } });
		await runSessionStart(h, ctx, "resume");
		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await h.commands.get("plan-exec-fresh")?.(undefined, makeFreshCtx(ctx, seeded, kickoff));
		expect(seeded).toEqual([]);
		expect(kickoff).toEqual([]);
		expect(ctx.notifications.some((notification) => notification.message.includes("Could not read the saved plan"))).toBe(true);
	});

	test("rejects fresh execution when the saved plan body differs from its stored identity", async () => {
		const h = await loadExtension();
		const planFile = join(plansRoot, "changed-plan.md");
		writeFileSync(planFile, `---\ncreated: changed\n---\n\n${PLAN_TEXT}\n`);
		const latestPlan = "Title: Newer selected plan\n\n## Plan\n1. A different step";
		const ctx = makeCtx({ entries: [{ type: "custom", customType: "plan-mode", data: {
			enabled: true,
			todos: [{ step: 1, text: "Do the first thing", completed: false }],
			lastPlanFile: planFile,
			lastPlanBodyHash: planBodyHash(latestPlan),
		} }] });
		ctx.sessionManager.getBranch().push(
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: PLAN_TEXT }] } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: latestPlan }] } },
		);
		await runSessionStart(h, ctx, "resume");
		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await h.commands.get("plan-exec-fresh")?.(undefined, makeFreshCtx(ctx, seeded, kickoff));
		expect(seeded).toEqual([]);
		expect(kickoff).toEqual([]);
		expect(ctx.notifications.some((notification) => notification.message.includes("Regenerate the plan"))).toBe(true);
	});

	test("keeps plan A identity across a refinement message and acknowledgement before plan B snapshot", async () => {
		const h = await loadExtension();
		const planFile = join(plansRoot, "refined-plan.md");
		const planB = "Title: Refined plan\n\n## Plan\n1. A distinct refined step";
		writeFileSync(planFile, `---\ncreated: original\n---\n\n${PLAN_TEXT}\n`);
		const branch: Harness["entries"] = [{
			type: "custom", customType: "plan-mode", data: {
				enabled: true,
				todos: [{ step: 1, text: "Do the first thing", completed: false }],
				lastPlanFile: planFile,
				lastPlanBodyHash: planBodyHash(PLAN_TEXT),
			},
		}];
		const ctx = makeCtx({ branch });
		await runSessionStart(h, ctx, "resume");
		branch.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: planB }] } });
		await runAgentEnd(h, ctx, [{ type: "text", text: "Acknowledged." }]);
		branch.push({ type: "custom", customType: "plan-mode", data: lastEntry(h) });
		writeFileSync(planFile, `---\ncreated: refined\n---\n\n${planB}\n`);
		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await h.commands.get("plan-exec-fresh")?.(undefined, makeFreshCtx(ctx, seeded, kickoff));
		expect(seeded).toEqual([]);
		expect(kickoff).toEqual([]);
		expect(ctx.notifications.some((notification) => notification.message.includes("Regenerate the plan"))).toBe(true);
	});

	test("accepts metadata-only changes to the saved historical plan", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/exec", "high", STAY_ACTION] });
		await enterPlanMode(h, ctx);
		await runAgentEnd(h, ctx);
		const planFile = (lastEntry(h).lastPlanFile as string);
		writeFileSync(planFile, `---\ncreated: metadata-only\ncwd: another-directory\n---\n\n${PLAN_TEXT}\n`);
		const branch = ctx.sessionManager.getBranch();
		branch.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: PLAN_TEXT }] } });
		branch.push({ type: "custom", customType: "plan-mode", data: lastEntry(h) });
		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await h.commands.get("plan-exec-fresh")?.(undefined, makeFreshCtx(ctx, seeded, kickoff));
		expect(kickoff).toHaveLength(1);
		expect(seeded).toHaveLength(1);
	});

	test("does not reapply --plan on reload when the selected branch has no plan state", async () => {
		const h = await loadExtension();
		h.setPlanFlag(true);
		const ctx = makeCtx({ branch: [] });
		await runSessionStart(h, ctx, "reload");
		expect(h.entries).toHaveLength(0);
		expect(h.activeTools).toContain("edit");
	});

	test("seeds the target and applies it in the replacement session", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_ACTION, "p/exec", "high", STAY_ACTION] });
		await enterPlanMode(h, ctx);
		await runAgentEnd(h, ctx);

		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await runFreshExecute(h, makeFreshCtx(ctx, seeded, kickoff));

		expect(kickoff).toHaveLength(1);
		expect(kickoff[0]).toContain("Inline implementation:");
		expect(seeded.at(-1)?.data?.executionRoute).toBe("inline");
		expect(seeded.at(-1)?.data?.executionConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });

		// Replacement instance: session_start runs before the kickoff is sent.
		const fresh = await loadExtension();
		const freshCtx = makeCtx({ entries: seeded });
		await runSessionStart(fresh, freshCtx, "new");

		expect(fresh.events).toEqual(["setModel:p/exec", "setThinking:high"]);
	});

	test("aborts before replacing the session when the target lacks credentials", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: true,
					todos: [{ step: 1, text: "Do the first thing", completed: false }],
					executing: false,
					lastPlanFile: join(plansRoot, "memory", "agent", ".plans", "plan.md"),
					lastPlanBodyHash: planBodyHash(PLAN_TEXT),
					executionConfig: { provider: "p", id: "exec", thinkingLevel: "high" },
				},
			},
		];
		const ctx = makeCtx({ entries, availableModels: [planModel, prePlanModel] });
		await runSessionStart(h, ctx, "resume");

		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await runFreshExecute(h, makeFreshCtx(ctx, seeded, kickoff));

		expect(seeded).toEqual([]);
		expect(kickoff).toEqual([]);
		expect(ctx.notifications.some((n) => n.message.includes("unavailable"))).toBe(true);
	});

	test("aborts before replacing the session when the target is unusable", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: true,
					todos: [{ step: 1, text: "Do the first thing", completed: false }],
					executing: false,
					lastPlanFile: join(plansRoot, "memory", "agent", ".plans", "plan.md"),
					lastPlanBodyHash: planBodyHash(PLAN_TEXT),
					executionConfig: { provider: "p", id: "deleted", thinkingLevel: "high" },
				},
			},
		];
		const ctx = makeCtx({ entries });
		await runSessionStart(h, ctx, "resume");

		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await runFreshExecute(h, makeFreshCtx(ctx, seeded, kickoff));

		expect(seeded).toEqual([]);
		expect(kickoff).toEqual([]);
		expect(ctx.notifications.some((n) => n.message.includes("Execution model not found"))).toBe(true);
	});

	test("does not re-apply the target when the executing session is resumed", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: false,
					todos: [{ step: 1, text: "Do the first thing", completed: false }],
					executing: true,
					executionConfig: { provider: "p", id: "exec", thinkingLevel: "high" },
				},
			},
		];
		const ctx = makeCtx({ entries });
		await runSessionStart(h, ctx, "resume");

		expect(h.events).toEqual([]);
	});

	test("seeds the review target and includes it in both kickoffs", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_REVIEW_ACTION, "p/exec", "high", STAY_ACTION] });
		await enterPlanMode(h, ctx);
		await runAgentEnd(h, ctx);

		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await runFreshExecute(h, makeFreshCtx(ctx, seeded, kickoff));

		expect(kickoff).toHaveLength(1);
		expect(kickoff[0]).toContain(REVIEW_LINE);
		expect(seeded.at(-1)?.data?.reviewConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });

		const fresh = await loadExtension();
		const freshCtx = makeCtx({ entries: seeded });
		await runSessionStart(fresh, freshCtx, "new");

		expect(fresh.events).toEqual([]);
		const context = await runBeforeAgentStart(fresh);
		expect(context?.message?.customType).toBe("plan-execution-context");
		expect(context?.message?.content).toContain(REVIEW_LINE);
	});

	test("aborts before replacing the session when the review target is unusable", async () => {
		const h = await loadExtension();
		const entries = [
			{
				type: "custom",
				customType: "plan-mode",
				data: {
					enabled: true,
					todos: [{ step: 1, text: "Do the first thing", completed: false }],
					executing: false,
					lastPlanFile: join(plansRoot, "memory", "agent", ".plans", "plan.md"),
					lastPlanBodyHash: planBodyHash(PLAN_TEXT),
					reviewConfig: { provider: "p", id: "deleted", thinkingLevel: "high" },
				},
			},
		];
		const ctx = makeCtx({ entries });
		await runSessionStart(h, ctx, "resume");

		const seeded: Harness["entries"] = [];
		const kickoff: string[] = [];
		await runFreshExecute(h, makeFreshCtx(ctx, seeded, kickoff));

		expect(seeded).toEqual([]);
		expect(kickoff).toEqual([]);
		expect(ctx.notifications.some((n) => n.message.includes("Review model not found"))).toBe(true);
	});
});

describe("review target", () => {
	test("configures and persists without switching models", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_REVIEW_ACTION, "p/exec", "high", STAY_ACTION] });
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(h.events).toEqual([]);
		expect(lastEntry(h).reviewConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });
		expect(lastEntry(h).executionConfig).toBeUndefined();
		expect(ctx.selectCalls.at(-1)?.title).toContain("review with p/exec @ high");
	});

	test("reset clears the review target", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			selects: [CONFIGURE_REVIEW_ACTION, "p/exec", "high", CONFIGURE_REVIEW_ACTION, REVIEW_RESET_LABEL, STAY_ACTION],
		});
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(lastEntry(h).reviewConfig).toBeUndefined();
		expect(ctx.selectCalls.at(-1)?.title).toContain("review with agent defaults");
	});

	test("cancelling the thinking dialog keeps the previous review target", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			selects: [CONFIGURE_REVIEW_ACTION, "p/exec", "high", CONFIGURE_REVIEW_ACTION, "p/plain", undefined, STAY_ACTION],
		});
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(lastEntry(h).reviewConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });
	});

	test("cancelling the model dialog keeps the previous review target", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_REVIEW_ACTION, "p/exec", "high", CONFIGURE_REVIEW_ACTION, undefined, STAY_ACTION] });
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(lastEntry(h).reviewConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });
	});

	test("clears the review target when plan mode is toggled off", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_REVIEW_ACTION, "p/exec", "high", STAY_ACTION] });
		await enterPlanMode(h, ctx);
		await runAgentEnd(h, ctx);
		expect(lastEntry(h).reviewConfig).toEqual({ provider: "p", id: "exec", thinkingLevel: "high" });

		await enterPlanMode(h, ctx);

		expect(lastEntry(h).reviewConfig).toBeUndefined();
	});

	test("includes the review line in the execute kickoff and the running context", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [CONFIGURE_REVIEW_ACTION, "p/exec", "high", EXECUTE_ACTION] });
		await enterPlanMode(h, ctx);
		ctx.model = planModel;

		await runAgentEnd(h, ctx);

		expect(h.sentMessages.at(-1)?.content).toContain(REVIEW_LINE);
		const context = await runBeforeAgentStart(h);
		expect(context?.message?.customType).toBe("plan-execution-context");
		expect(context?.message?.content).toContain(REVIEW_LINE);
	});

	test("omits the review line when no review target is configured", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [EXECUTE_ACTION] });
		await enterPlanMode(h, ctx);
		ctx.model = planModel;

		await runAgentEnd(h, ctx);

		expect(h.sentMessages.at(-1)?.content).not.toContain("Review model:");
		const context = await runBeforeAgentStart(h);
		expect(context?.message?.content).not.toContain("Review model:");
	});
});

describe("model picker ordering", () => {
	test("lists scoped models first, deduped, skipping unavailable ones", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			selects: [CONFIGURE_ACTION, undefined, STAY_ACTION],
			// execModel is scoped but not available (no credentials): it must not be offered.
			availableModels: [planModel, prePlanModel, noThinkingModel],
			scopedModels: [
				{ model: noThinkingModel },
				{ model: execModel },
				{ model: noThinkingModel },
				{ model: { provider: "q", id: "ghost" } },
			],
		});
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(ctx.selectCalls[1]?.options).toEqual([RESET_LABEL, "p/plain", "p/planner", "p/pre-plan"]);
	});

	test("uses the same ordering for the review picker", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			selects: [CONFIGURE_REVIEW_ACTION, undefined, STAY_ACTION],
			scopedModels: [{ model: execModel }],
		});
		await enterPlanMode(h, ctx);

		await runAgentEnd(h, ctx);

		expect(ctx.selectCalls[1]?.options).toEqual([
			REVIEW_RESET_LABEL,
			"p/exec",
			"p/planner",
			"p/pre-plan",
			"p/plain",
		]);
	});
});

describe("progress tracking", () => {
	test("publishes verified parent progress without counting a native child notice", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ entries: executionEntries([
			{ step: 1, text: "First step", completed: false },
			{ step: 2, text: "Second step", completed: false },
		]) });
		await runSessionStart(h, ctx, "resume");
		await h.handlers.get("turn_end")?.[0]?.({
			message: { role: "custom", customType: "subagent-notify", content: [{ type: "text", text: "[DONE:1]" }] },
		}, ctx);
		expect(getBus().todos?.items.map((item) => item.completed)).toEqual([false, false]);
		await runTurnEnd(h, ctx, [{ type: "text", text: "Verified the first step.\n[DONE:1] [DONE:2] PR A is force-pushed and GitHub reports it mergeable." }]);
		expect(getBus().todos?.items.map((item) => item.completed)).toEqual([true, true]);
		expect(lastEntry(h).todos).toEqual(getBus().todos?.items);
	});

	test("keeps an appended todo snapshot immutable within the same runtime", async () => {
		const h = await loadExtension();
		const entries = executionEntries([{ step: 1, text: "First step", completed: false }]);
		const ctx = makeCtx({ entries });
		await runSessionStart(h, ctx, "resume");
		await runTurnEnd(h, ctx, [{ type: "text", text: "[DONE:1]" }]);
		const appendedSnapshot = h.entries.at(-1)?.data?.todos as { completed: boolean }[];
		expect(appendedSnapshot).not.toBe(entries[0]?.data?.todos);
		expect((entries[0]?.data?.todos as { completed: boolean }[])[0]?.completed).toBe(false);
		expect(appendedSnapshot[0]?.completed).toBe(true);
	});

	test("recognizes completion markers in thinking blocks", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: executionEntries([
				{ step: 1, text: "First step", completed: false },
				{ step: 2, text: "Second step", completed: false },
			]),
		});
		await runSessionStart(h, ctx, "resume");

		await runTurnEnd(h, ctx, [
			{ type: "thinking", thinking: "Step 1 is complete." },
			{ type: "text", text: "Continuing with the next step." },
		]);

		expect(lastEntry(h).todos).toEqual([
			{ step: 1, text: "First step", completed: true },
			{ step: 2, text: "Second step", completed: false },
		]);
	});

	test("recognizes visible marker variants and affirmative Step phrasing", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: executionEntries([
				{ step: 1, text: "First step", completed: false },
				{ step: 2, text: "Second step", completed: false },
				{ step: 3, text: "Third step", completed: false },
			]),
		});
		await runSessionStart(h, ctx, "resume");

		await runTurnEnd(h, ctx, [{ type: "text", text: "[DONE 1]  \nDone: 2  \nStep 3 is complete.  " }]);

		expect(lastEntry(h).todos).toEqual([
			{ step: 1, text: "First step", completed: true },
			{ step: 2, text: "Second step", completed: true },
			{ step: 3, text: "Third step", completed: true },
		]);
	});

	test("does not advance on negative or unrelated phrasing", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: executionEntries([
				{ step: 1, text: "First step", completed: false },
				{ step: 2, text: "Second step", completed: false },
			]),
		});
		await runSessionStart(h, ctx, "resume");

		await runTurnEnd(h, ctx, [
			{ type: "text", text: "Step 1 is not done. Step 2 incomplete. Not done: 1. [DONE:99]" },
		]);

		expect(lastEntry(h).todos).toEqual([
			{ step: 1, text: "First step", completed: false },
			{ step: 2, text: "Second step", completed: false },
		]);
	});

	test("does not double-count repeated markers", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: executionEntries([{ step: 1, text: "First step", completed: false }]),
		});
		await runSessionStart(h, ctx, "resume");

		await runTurnEnd(h, ctx, [
			{ type: "text", text: "[DONE:1] [DONE 1] Done: 1 Step 1 is complete" },
		]);
		await runTurnEnd(h, ctx, [{ type: "text", text: "Step 1 is complete" }]);

		expect(lastEntry(h).todos).toEqual([{ step: 1, text: "First step", completed: true }]);
	});

	test("restores completion markers from thinking on resume", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: [
				...executionEntries([
					{ step: 1, text: "First step", completed: false },
					{ step: 2, text: "Second step", completed: false },
				]),
				{ type: "custom", customType: "plan-mode-execute", data: {} },
				{
					type: "message",
					message: { role: "assistant", content: [{ type: "thinking", thinking: "[DONE:2]" }] },
				},
			],
		});
		await runSessionStart(h, ctx, "resume");
		await runTurnEnd(h, ctx, [{ type: "text", text: "" }]);

		expect(lastEntry(h).todos).toEqual([
			{ step: 1, text: "First step", completed: false },
			{ step: 2, text: "Second step", completed: true },
		]);
	});

	test.each([
		"All steps are complete.",
		"Once the plan is complete, run verification.",
		"All steps are done, except step 3.",
	])("does not infer completion from a whole-plan summary: %s", async (text) => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: executionEntries([
				{ step: 1, text: "First step", completed: false },
				{ step: 2, text: "Second step", completed: false },
			]),
		});
		await runSessionStart(h, ctx, "resume");
		await runTurnEnd(h, ctx, [{ type: "text", text: "Working." }]);

		await runAgentEnd(h, ctx, [{ type: "text", text }]);

		expect(h.sentMessages).toEqual([]);
		expect(lastEntry(h).executing).toBe(true);
		expect(lastEntry(h).todos).toEqual([
			{ step: 1, text: "First step", completed: false },
			{ step: 2, text: "Second step", completed: false },
		]);
	});

	test("does not complete the plan on a negative visible summary", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: executionEntries([
				{ step: 1, text: "First step", completed: false },
				{ step: 2, text: "Second step", completed: false },
			]),
		});
		await runSessionStart(h, ctx, "resume");
		await runTurnEnd(h, ctx, [{ type: "text", text: "Working." }]);

		await runAgentEnd(h, ctx, [{ type: "text", text: "The plan is not complete; not all steps are done yet." }]);

		expect(h.sentMessages).toEqual([]);
		expect(lastEntry(h).executing).toBe(true);
		expect(lastEntry(h).todos).toEqual([
			{ step: 1, text: "First step", completed: false },
			{ step: 2, text: "Second step", completed: false },
		]);
	});

	test("does not complete the plan from thinking-only summary text", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({
			entries: executionEntries([
				{ step: 1, text: "First step", completed: false },
				{ step: 2, text: "Second step", completed: false },
			]),
		});
		await runSessionStart(h, ctx, "resume");
		await runTurnEnd(h, ctx, [{ type: "text", text: "Working." }]);

		await runAgentEnd(h, ctx, [
			{ type: "thinking", thinking: "All steps are complete." },
			{ type: "text", text: "Still finishing the last step." },
		]);

		expect(h.sentMessages).toEqual([]);
		expect(lastEntry(h).executing).toBe(true);
		expect(lastEntry(h).todos).toEqual([
			{ step: 1, text: "First step", completed: false },
			{ step: 2, text: "Second step", completed: false },
		]);
	});
});

describe("plan extraction and persistence", () => {
	test("saves visible plan text with full step text and ignores reasoning drafts", async () => {
		const h = await loadExtension();
		const ctx = makeCtx({ selects: [STAY_ACTION] });
		await enterPlanMode(h, ctx);

		const visible = [
			"Title: Full text plan",
			"",
			"## Plan",
			"1. **Investigate** the `plan-mode` parser path for steps that contain **bold**, `code`, and a long verify command — verify: bun test ai/pi/tests/plan-mode-progress.test.ts",
			"2. Document the parser change",
		].join("\n");
		await runAgentEnd(h, ctx, [
			{ type: "thinking", thinking: "## Plan\n1. Draft step from reasoning that must not be saved" },
			{ type: "text", text: visible },
		]);

		const todos = lastEntry(h).todos as { text: string; completed: boolean }[];
		expect(todos).toHaveLength(2);
		expect(todos[0]?.text).toBe(
			"Investigate the plan-mode parser path for steps that contain bold, code, and a long verify command — verify: bun test ai/pi/tests/plan-mode-progress.test.ts",
		);
		expect(todos[0]?.text.endsWith("...")).toBe(false);

		const planFile = lastEntry(h).lastPlanFile as string;
		const saved = readFileSync(planFile, "utf8");
		expect(saved).toContain("verify: bun test ai/pi/tests/plan-mode-progress.test.ts");
		expect(saved).not.toContain("Draft step from reasoning");
	});
});
