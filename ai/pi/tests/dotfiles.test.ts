import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SessionEntry, SessionStartEvent } from "@earendil-works/pi-coding-agent";

const tempDirs: string[] = [];
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });

const originalDotfilesDir = process.env.DOTFILES_DIR;

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (originalDotfilesDir === undefined) delete process.env.DOTFILES_DIR;
	else process.env.DOTFILES_DIR = originalDotfilesDir;
});

async function startup({ handoff = false, unrelated = false, mainPlan = false, localAhead = false, directoryPlan = false } = {}) {
	const root = mkdtempSync(join(tmpdir(), "dotfiles-start-"));
	tempDirs.push(root);
	git(root, "init", "-q");
	git(root, "config", "user.email", "test@example.com");
	git(root, "config", "user.name", "Test");
	writeFileSync(join(root, "base"), "base\n");
	writeFileSync(join(root, ".gitignore"), "private/\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "base");
	if (localAhead) {
		const remote = join(mkdtempSync(join(tmpdir(), "dotfiles-remote-")), "remote.git");
		tempDirs.push(dirname(remote));
		git(root, "clone", "--bare", "-q", root, remote);
		git(root, "remote", "add", "origin", remote);
		git(root, "push", "-qu", "origin", "HEAD");
		writeFileSync(join(root, "local-only"), "ahead\n");
		git(root, "add", "local-only");
		git(root, "commit", "-qm", "local only");
	}
	const privateDir = join(root, "private");
	mkdirSync(privateDir);
	git(privateDir, "init", "-q");
	git(privateDir, "config", "user.email", "test@example.com");
	git(privateDir, "config", "user.name", "Test");
	writeFileSync(join(privateDir, "base"), "base\n");
	git(privateDir, "add", ".");
	git(privateDir, "commit", "-qm", "base");
	const plansDir = join(mainPlan ? root : privateDir, "ai/shared/memory/agent/.plans");
	mkdirSync(plansDir, { recursive: true });
	const planFile = join(plansDir, "20261214-plan.md");
	writeFileSync(planFile, "plan\n");
	if (directoryPlan) {
		rmSync(planFile);
		mkdirSync(planFile);
		writeFileSync(join(planFile, "dirty.md"), "dirty\n");
	}
	if (unrelated) writeFileSync(join(plansDir, "other-plan.md"), "unrelated plan\n");
	const outside = mkdtempSync(join(tmpdir(), "dotfiles-plan-link-"));
	tempDirs.push(outside);
	const outsideLink = join(outside, "plans-link");
	symlinkSync(plansDir, outsideLink);
	const eventPlanFile = join(outsideLink, "20261214-plan.md");
	process.env.DOTFILES_DIR = root;

	const entries: SessionEntry[] = handoff ? [{
		type: "custom",
		id: "plan-entry",
		timestamp: new Date().toISOString(),
		customType: "plan-mode",
		data: { executing: true, lastPlanFile: eventPlanFile },
	}] : [];
	const handlers = new Map<string, (event: SessionStartEvent, ctx: unknown) => Promise<void>>();
	const selects: string[] = [];
	const pi = {
		on: (event: string, handler: (event: SessionStartEvent, ctx: unknown) => Promise<void>) => handlers.set(event, handler),
		registerCommand: () => undefined,
	};
	const extension = (await import("../extensions/dotfiles.ts")).default;
	extension(pi as never);
	const notifications: string[] = [];
	const ctx = {
		ui: {
			notify: (message: string) => { notifications.push(message); },
			select: async (prompt: string) => { selects.push(prompt); return "Later"; },
		},
		sessionManager: { getBranch: () => entries },
	};
	await handlers.get("session_start")!({ type: "session_start", reason: "new" }, ctx);
	return { selects, notifications };
}

describe("dotfiles startup prompts", () => {
	test("fresh execution handoff with only its saved plan does not prompt", async () => {
		const { selects } = await startup({ handoff: true });
		expect(selects).toHaveLength(0);
	}, 30_000);

	test("ordinary new session still prompts for the dirty plan", async () => {
		const { selects } = await startup();
		expect(selects).toHaveLength(1);
	}, 30_000);

	test("fresh execution handoff still prompts for unrelated changes in the plans directory", async () => {
		const { selects } = await startup({ handoff: true, unrelated: true });
		expect(selects).toHaveLength(1);
	}, 30_000);

	test("fresh execution handoff does not exclude a plan path replaced by a directory", async () => {
		const { selects } = await startup({ handoff: true, directoryPlan: true });
		expect(selects).toHaveLength(1);
	}, 30_000);

	test("fresh execution handoff still prompts for unpushed commits", async () => {
		const { selects, notifications } = await startup({ handoff: true, localAhead: true });
		expect(selects).toHaveLength(1);
		expect(notifications[0]).toContain("dotfiles: 1 unpushed —");
	}, 30_000);

	test("fresh execution handoff also excludes a plan in the main repo", async () => {
		const { selects } = await startup({ handoff: true, mainPlan: true });
		expect(selects).toHaveLength(0);
	}, 30_000);

	test("literal pathspec mode does not hide unrelated changes", async () => {
		const oldLiteral = process.env.GIT_LITERAL_PATHSPECS;
		process.env.GIT_LITERAL_PATHSPECS = "1";
		try {
			const { selects } = await startup({ handoff: true, unrelated: true });
			expect(selects).toHaveLength(1);
		} finally {
			if (oldLiteral === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
			else process.env.GIT_LITERAL_PATHSPECS = oldLiteral;
		}
	}, 30_000);
});
