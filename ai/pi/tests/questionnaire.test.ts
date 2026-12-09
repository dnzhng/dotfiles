import { expect, mock, test } from "bun:test";

interface CapturedWidget {
	render(width: number): string[];
	handleInput(data: string): void;
}

let registered: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;

mock.module("@earendil-works/pi-tui", () => ({
	Editor: class {
		onSubmit?: (value: string) => void;
		setText() {}
		render(width: number) { return ["x".repeat(width)]; }
		handleInput() {}
	},
	Key: { enter: "enter", up: "up", down: "down", escape: "escape", tab: "tab", right: "right", left: "left", ctrlAlt: (key: string) => `ctrl-alt-${key}`, ctrlShift: (key: string) => `ctrl-shift-${key}`, shift: (key: string) => `shift-${key}` },
	isKeyRelease: () => false,
	matchesKey: (input: string, key: string) => input === key,
	Text: class {},
	visibleWidth: (text: string) => text.length,
	truncateToWidth: (text: string, width: number) => text.slice(0, width),
	wrapTextWithAnsi: (text: string, width: number) => {
		const lines: string[] = [];
		for (let i = 0; i < text.length; i += width) lines.push(text.slice(i, i + width));
		return lines.length ? lines : [""];
	},
}));
mock.module("typebox", () => ({ Type: new Proxy({}, { get: () => (..._args: unknown[]) => ({}) }) }));

test("questionnaire rerenders cached lines at the current width without losing selection", async () => {
	let widget: CapturedWidget | undefined;
	const pi = { registerTool: (tool: { execute: (...args: unknown[]) => Promise<unknown> }) => { registered = tool; } };
	const { registerQuestionnaireTool } = await import("../extensions/plan-mode/questionnaire.ts");
	registerQuestionnaireTool(pi as never);
	const ui = {
		custom: async (factory: (tui: { requestRender(): void }, theme: never, kb: never, done: (value: never) => void) => CapturedWidget) =>
			new Promise((resolve) => {
				widget = factory({ requestRender() {} }, { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text, dim: (text: string) => text } as never, undefined as never, resolve as never);
		}),
	};
	const pending = registered!.execute("id", { questions: [{ id: "choice", prompt: "Choose one response carefully after reviewing the details provided here before selecting an option", options: [{ value: "a", label: "First" }, { value: "b", label: "Second" }, { value: "c", label: "Third" }], allowOther: false }] }, undefined, undefined, { mode: "tui", ui });
	widget!.render(100);
	widget!.handleInput("down");
	const wide = widget!.render(100);
	const narrow = widget!.render(60);
	const wideAgain = widget!.render(100);
	expect(narrow.every((line) => line.length <= 60)).toBe(true);
	expect(narrow.length).toBeGreaterThan(wide.length);
	expect(narrow).not.toEqual(wide);
	expect(wideAgain).toEqual(wide);
	widget!.handleInput("enter");
	const result = await pending as { details: { answers: Array<{ value: string }> } };
	expect(result.details.answers[0]?.value).toBe("b");
});
