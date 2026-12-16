# pi

pi (coding agent) settings. `~/.pi/agent/AGENTS.md` itself is managed by
`../shared/install.sh` — this folder holds pi-specific extras.

## Themes

`themes/base16-ocean-dark.json` — pi TUI theme built from the same base16-ocean
palette as `vim/vimrc` (`colorscheme base16-ocean`, ANSI slots in the OSC block).
Text ramp follows base16: `dim`=base04 (tertiary), `muted`=base04 (secondary),
`text`=base05 — pi's default footer renders almost entirely in `dim`, so these
tokens control its legibility. (`dim` was briefly base03, but 2.7:1 contrast is
too weak for the footer; vim reserves base03 for comments only.)

## Extensions

`extensions/box-editor.ts` — restyles the input editor as a borderless dark
panel instead of the default two horizontal rules. Subclasses `CustomEditor`
and post-processes `super.render()`, so cursor/scroll/autocomplete/wrapping
behave identically. Every line is filled with `EDITOR_BG` (default `#1c222b`,
well below the pane's `base00`; re-applied after embedded SGR resets so the
fake cursor doesn't punch holes in it), and the top/bottom border lines
become blank padding rows — no frame glyphs. A half-block ▌ accent bar runs
down the left of every row (padding included), colored with the editor's
borderColor — quiet at rest, thinking-level/bash colors when active. When the
autocomplete menu opens, the input's bottom border becomes a horizontal rule
separating input from menu options, and the bar continues through the menu.
Scroll-indicator borders keep only their "↑ N more" text. Layout knobs at the top of the file: `OUTER_MARGIN`
(blank cols each side, default 2), `INNER_PAD` (cols between panel edge and
text, default 1), `EDITOR_BG`.

The same file also insets pi's built-in footer by `OUTER_MARGIN` (idempotent
`FooterComponent.prototype.render` patch, same mechanism as max-width.ts) so
the footer's left/right edges land on the panel edges instead of the screen
edges — one continuous bottom dock.

`extensions/splash.ts` — centered startup header via the public
`ctx.ui.setHeader()` API: a two-column block of equal-width columns with a
thin │ divider — the block-letter pi logo in the theme accent color above
session info (version / model / branch / cwd), both centered within the left
column, loaded resources (context / skills / prompts / extensions / themes)
on the right, the left column vertically centered against the taller sections
list. Resources are gathered from
`~/.pi/agent` + `settings.json`
(pi doesn't expose its resourceLoader to extensions); themes via
`ctx.ui.getAllThemes()`. Stacks to one column on narrow terminals. Vertically
centers within the estimated viewport (terminal minus dock), so the
end-following scroll view never clips the logo. Applied on startup, new, and
reload; skipped on resume/fork. Pairs with `"quietStartup": true` in
settings.base.json, which hides pi's built-in resources list so it isn't
duplicated below the splash.

`extensions/max-width.ts` — caps the chat transcript to a left-justified
column (`MAX_WIDTH`, default 95) while editor and footer stay full-width, in
both regular and fullscreen (`tuiMode`) modes. pi has no native
max-content-width, so this is a private-API monkey-patch on two prototypes
(on the prototype because extensions only see the renderer through a proxy):
regular mode wraps `TuiBase.render`, where the transcript container mounts as
the first TUI child; fullscreen's layout engine sizes the transcript viewport
via `ScrollView.getContentWidth`, so the primary scroll view's content width
is capped instead (scrollbar stays at the terminal's right edge). Any
structural surprise in regular mode falls back to stock full-width rendering.
Idempotent, re-applies on `/reload`.

MCP servers are split between pi's built-in MCP extension (`builtin:mcp`) and
`extensions/mcp-projects/`. The canonical dotfiles MCP store
(`private/ai/shared/mcp/servers.json`) is installed by the store's install.sh
(itself run from `ai/claude/install.sh`), which generates both configs per-
machine:

- `~/.pi/agent/mcp.json` — global servers, `{{MCP_USHER_PORT}}` resolved.
  builtin:mcp connects them, serves `pi mcp` CLI + the `/mcp` TUI manager
  (sign-in, enable/disable, exposure, reconnect), and handles tool naming
  (`mcp__<server>__<tool>`), retries, OAuth, and resources. Dotfiles are
  authoritative for server names they define; servers added with `pi mcp add`
  and `/mcp` changes to a store-defined server's `exposure`/`enabled` survive
  regenerating the file.
- `~/.pi/agent/mcp-projects.json` — project-keyed servers (carrot:
  figma-desktop, playwright). `extensions/mcp-projects/` reads it on every
  `session_start`, matches keys by dash-joined trailing path segments
  ("carrot" matches anywhere in a `.../carrot/` tree, graft worktrees
  included), and registers matches with `pi.registerMcpServer()`;
  `$PI_MCP_PROJECTS` overrides the path. The extension carries no
  machine-specific paths and needs no npm install.

Both files are generated with `"exposure": "deferred"`, so tools surface
through the built-in `tool_search` on demand instead of the default
`codemode` scripts; switch a server to codemode in `/mcp` to opt out. Known
server-side limitation, same as claude: `figma-desktop` hangs unless the
Figma desktop app is running.

`extensions/dotfiles.ts` — startup out-of-date check + `/sync` command for
the dotfiles repo. Repo root: `$DOTFILES_DIR`, else the first of
`~/Code/dotfiles`, `~/dotfiles` with a `.git` (same env-override-then-convention
pattern as `$PI_AGENT_STORE`). On session_start (skipped for resume/fork) it
fetches both repos (main + `private/`, best-effort, 15s timeout so offline
startup never blocks), then warns once in chat when anything is actionable —
uncommitted changes, unpushed or behind commits, or an installed AGENTS.md
destination that no longer byte-matches the merged base+private build (i.e. a
Gohan overwrite) — and a select offers "Run sync now". Both that and `/sync`
run `sync.sh` at the repo root (commit → pull --rebase → push → re-run every
install.sh) async and notify on completion. See the root Readme's "Syncing
across machines".

`extensions/quit.ts` — type `quit` (no slash) to exit pi, matching other agent
harnesses. Intercepts the exact input "quit" from the interactive editor and
calls `ctx.shutdown()` (the same graceful path as `/quit`, so cleanup hooks
fire). Exact match only — "Quit", "quit please", and RPC/scripted input all
pass through to the LLM.

`extensions/notification.ts` — rings the terminal bell when pi is waiting on
you: the final reply of a run, or the `questionnaire` dialog. The normal case
rings from `message_end` on an assistant message with `stopReason: "stop"`,
deliberately not from `agent_end`/`agent_settled` alone — plan-mode's
`agent_end` handler blocks on its post-plan menu, so a bell at settle time
would only ring after the menu was already answered. An `agent_settled` handler
covers the rest: a run ending without a normal reply (provider error,
unrecovered truncation) still leaves pi waiting, and settling is the first
point where retries and compaction are known to be done. Non-`stop` endings are
skipped at `message_end` because a retried one would repeat the bell, and a
recoverable truncation is dropped from history — ringing there would announce
a reply you never see.
Tool-use turns and Esc aborts stay silent; a `ctx.mode === "tui"` guard keeps
subagent children (in-process sessions bound to mode `print`) and print/json/rpc
runs quiet — in json mode a stray BEL would corrupt the output stream.
`/notification` flips it, `/notification on|off` sets it directly; the flag is
machine-local in `~/.pi/agent/notification.json`, defaults to on, and is
deliberately not in `settings.base.json` (it's per-machine, and pi rewrites
that file). Another running session picks the change up when it next starts.
Relies on the default bell behavior of WezTerm and tmux, so it works over ssh
to bento too.

`extensions/ocean-terminal.ts` — swaps the terminal palette to base16-ocean for
the duration of a pi session, porting the VimEnter/VimLeave OSC block from
`vim/vimrc` (pi themes can't set the app background, so true immersion requires
the terminal itself to switch). Applies all 16 ANSI slots + fg/bg/cursor on
`session_start`; restores terminal defaults on `session_shutdown` with reason
`quit` only, so `/new`, `/resume`, `/fork`, `/reload` don't flash the old
palette. Inside tmux it uses DCS passthrough (needs `allow-passthrough on`,
tmux.conf sets it).

Everything it does is scoped per-pane when tmux is present, so colors never
bleed into sibling panes/windows (WezTerm's `window_background_opacity` only
applies to default-background cells, so the explicit per-pane fills below are
also what makes pi opaque):

- **Inside tmux** (the common case): sets `window-style bg=#2b303b,fg=#c0c5ce`
  and all 16 `pane-colours[]` slots on pi's pane (`$TMUX_PANE`) — tmux fills
  the pane with explicit colors (opaque in WezTerm) and resolves palette
  indexes to ocean RGB on the wire. Nothing terminal-wide is emitted; on
  start it also emits OSC 104/110/111/112 resets to clean up any swap leaked
  by the non-tmux path or older versions. All pane options are unset on quit,
  but only by the owning pi: since `$TMUX_PANE` is inherited by any pi spawned
  from the pane (agent `pi -p` calls, manual nesting), quit-time clearing is
  guarded by an `@ocean-terminal-pid` marker — a nested pi leaves a living
  owner's styling alone, and a stale marker (owner dead, or its pid recycled
  to a non-pi process such as the pane's own shell) is retaken on next start.
- **Outside tmux**: terminal-wide OSC palette swap (the vimrc block) —
  colors only, no opacity automation (pi stays translucent there; the
  per-pane fill is a tmux-only trick).

Caveat: if pi is killed with SIGKILL the restores never fire (same failure
mode as vim). Reset manually with:

```bash
tmux set -pu -t "$TMUX_PANE" window-style
tmux set -pu -t "$TMUX_PANE" pane-colours
printf '\033]104\007\033]110\007\033]111\007\033]112\007'
```

`extensions/conductor-mode/` — director mode enabled by default in interactive
TUI sessions (`/conductor` toggles it, `/conductor status` inspects the worker).
It adds a single owned worker; the parent keeps its normal tools and delegates
implementation by default through a Speed/Quality worker.
`conductor_worker` actions include `models` (bounded, searchable available-model
catalog), `start`, `status`, `steer`, `stop`, and `resume`. The parent keeps its
model and thinking level. Cancel starts nothing. A worker that may have started
after an uncertain RPC reply remains unresolved; use `/conductor status` or
`conductor_worker({ action: "status" })` to reconcile exact native status. The
slot is released only by matching terminal lifecycle and process-terminal proof
(or matching terminal `not-started` proof); missing/unknown evidence and stop
acknowledgments do not release it. If a spawn reply is ambiguous, or a retained
run's resume reply is ambiguous, use `/conductor status` and the native Agents
sidebar/stop controls to inspect the worker. The slot remains reserved; resuming
the same locked session preserves that reservation. If recovery requires quitting
and opening a fresh session, do so only after independently verifying that no old
writer remains in the checkout. A stop acknowledgment alone is not proof that
writing has stopped. A detached worker may continue after Pi quits; quitting is
not a stop request. Reopening the same session retains unresolved ownership and
blocks duplicate dispatch; a completed eligible run remains available for
same-model follow-up resume.

`extensions/plan-mode/` — read-only exploration mode, toggled with `/plan`,
`Ctrl+Alt+P`, or the `--plan` startup flag. Enabling swaps the active tool set
to read-only (`edit`/`write` removed, other active tools kept, restored on
exit) and hooks `tool_call` to block bash outside a read-only allowlist
(utils.ts: a destructive-pattern denylist and a safe-pattern allowlist, both
must pass). While enabled, a `[PLAN MODE ACTIVE]` prompt is injected every
turn — and filtered back out of context once disabled — steering the model to
a numbered `Plan:` list with a verify check per step. On `agent_end` the steps
are extracted and a select offers delegated execution, inline execution,
fresh-session execution, model configuration, Stay, and Refine.
Delegated execution keeps the pre-plan model and thinking level in the parent
session while workers use the configured execution target. A single worker can
edit in place. Independent lanes use read-only `plan-patch-worker` agents to
prepare patches in parallel without worktrees; the parent applies them one at a
time and verifies the result before marking `[DONE:n]`. Concurrent writers
require explicit opt-in to separate checkouts. The Agents sidebar shows worker
milestones and their age; on narrow terminals it uses compact rows below the
editor. Inline execution honors the configured execution target; a fresh session
with no target starts on Pi’s default model.
Plan rows in the sidebar stay compact. From an empty editor, press `→` to
focus the sidebar, `Tab` to switch between Agents and Plan, `↑` / `↓` to
select a step, and `Enter` to open its full text and verification. Scroll the
overlay with arrows or Page Up / Page Down; `Esc` closes it.
Progress (`📋 n/m` status + strikethrough widget, "Plan Complete" summary when
all steps land) is tracked via `[DONE:n]` markers in parent assistant replies,
either standalone or as a contiguous leading group before optional prose. Bare
`Done: n` remains standalone-only. Inline or fenced examples and child completion
notices do not count. State
(enabled/todos/executing/route/pre-plan model and thinking/tool set) persists
via `appendEntry`, so resume restores a mid-execution plan, re-scanning only
messages after the last execute marker for `[DONE:n]` tags. Each
produced/refined plan is also saved verbatim (frontmatter: `created` + `cwd`)
as a timestamped `YYYYMMDD-HHMMSS-<slug>.md` to the shared plans store —
`~/.pi/agent/memory/.plans` — inside the install.sh memory-store symlink
(`private/ai/shared/memory/agent/.plans`; the dot-prefix sorts it above the
per-project memory folders); `$PI_AGENT_STORE` overrides, resolved as `<root>/memory/agent/.plans`
— and the saved path
is referenced during execution, so plans stay referenceable across sessions
and harnesses without living in context.

`extensions/subagent/config.json` — config for the `pi-subagents` package
extension (it reads `~/.pi/agent/extensions/subagent/config.json`, which
install.sh creates by symlinking this whole directory). `fleetView` and
`asyncWidget` are off — subagent visibility is owned by the
`extensions/side-panel/` sidebar instead. `forceTopLevelAsync: true`
rewrites every depth-0 `subagent` tool call — even an explicit
`async: false` — into a background run, so runs always write `status.json`
and appear in the side-panel Agents list (foreground runs are in-memory
only and can't be shown there); the parent is woken natively with the
result instead of blocking. Note this also forces `clarify: false`. If a
genuinely blocking top-level run is ever needed, the only escape is
removing the flag (then `/reload`) or a `foregroundOnly` agent — no
per-call override exists at depth 0.

`extensions/memory.ts` — injects the cwd project's long-term memory index
(`MEMORY.md`) into the system prompt, mirroring Claude Code's per-project
auto-memory. Store: `~/.pi/agent/memory` (install.sh symlinks it to
`private/ai/shared/memory/agent`; `$PI_AGENT_STORE` overrides, resolved as
`<root>/memory/agent`). cwd →
project matching mirrors ai/claude/install.sh's slug-suffix rule (longest
name wins) plus an interior-segment fallback so graft worktrees
(`~/grafts/carrot/<slug>`) resolve to their repo; no match → nothing
injected (zero token cost). Only the index is ever injected — the global
section is already inlined by ai/claude/install.sh, and linked memory files
are read on demand — so per-session cost is the index alone. The block is
appended to the system prompt on every `before_agent_start` (stateless,
survives compaction, rides prompt caching) and re-read when MEMORY.md's
mtime changes, so memories written mid-session appear without a restart.
Subagent sessions load ambient extensions: fresh-context children get the
index for their own cwd (cross-repo recall); fork-context children inherit
the parent's system prompt instead — use fresh context when spawning a
child into another repo. `/memory` shows the current match.

`extensions/live-share/` (private overlay, `private/ai/shared/pi/extensions/`) — shares the current pi session with a coworker
through the Bento Remote coworker URL (`http://<bento-host>.carro.ts.net/#token=<secret>`),
backed by Tailscale Serve on Bento Remote — never Funnel. Two modes: **direct**
(pi runs inside Bento Remote → Serve straight to the loopback session server)
and **via-bento** (pi runs locally → SSH reverse tunnel into Bento Remote →
Serve proxies to the remote loopback tunnel port; prompts travel back through
the tunnel and execute on the local machine). the command is `/collab`
(pi's built-in gist share keeps `/share`); it auto-detects the mode
(via `bento remote show`'s instance IP matching this host — reliable even
where `BENTO_IS_REMOTE` isn't set — else `bento remote status` locally) and
`/collab direct|via-bento|status|stop` force it. Bearer-gated APIs, loopback-only
bindings, bounded inert-text projection, foreign Serve state preserved,
fingerprint-gated cleanup. Security model, the confirmed bento
reverse-forward contract (`--args` pass-through, port 1749 reserved for
tether), and crash/stale-route recovery are documented in
`private/ai/shared/pi/extensions/live-share/README.md` — read it
before the first share; anyone with the bearer link can prompt, and prompts
may run tools on the originating machine.

`extensions/enabled-models.ts` — keeps pi's scoped-model list in sync with the
private overlay; see [Scoped models](#scoped-models).

## Settings

`settings.base.json` — portable preferences, merged into
`~/.pi/agent/settings.json` by install.sh (same pattern as `ai/claude`,
simpler). Keys the base defines win; machine-local keys it doesn't define
(`defaultProvider`, `defaultModel`, `lastChangelogVersion`, `tuiMode`) are
preserved; `packages` is unioned so a package installed on one machine isn't
dropped by the next install run.

`packages` only lists packages this repo owns (currently `npm:pi-subagents`).
Some pi packages (`pi-web-access`, `@ff-labs/pi-fff`) are managed externally —
Gohan's `pi-config` hook merges them into `~/.pi/agent/settings.json` and owns
their declarations. Don't add them here: the union merge would keep entries
that Gohan later removes, and a stale second spelling can make pi load the
extension twice. Deliberately NOT a symlink —
pi rewrites settings.json at runtime, which would dirty the repo and leak
machine-specific providers to machines that don't have them.

The `skills` array points pi at `~/.claude/skills` — the shared skills
installed by `ai/shared/install.sh` (lazygit, vim, ...), so pi discovers the
same skills as Claude Code and opencode with no extra symlinks. They appear
in the model's context by description, and each is also invocable as
`/skill:<name>` (`enableSkillCommands` defaults to true).

Contract: if you change a preference via `/settings` and want it on every
machine, port it into `settings.base.json`, commit, and re-run install.sh
elsewhere. Note a running pi session rewrites settings.json from in-memory
state and can clobber a fresh merge — re-run install.sh with pi closed (or
just /reload and re-check) if a key seems to vanish.

## Updates

`pi update` updates Pi itself. `settings.base.json` sets `selfUpdateCommand`
to `["gohan", "update", "pi"]` (the normal install merge writes it to
`~/.pi/agent/settings.json`), so Pi runs the same Gohan install/update path
that owns the `pi` wrapper and version switch instead of replacing an npm
package underneath it. The configured command runs only when pi.dev reports a
newer release (or with `--force`); running `gohan update pi` directly does the
same binary update.

This only changes how the Pi binary is updated. It does not restore
`enabledModels`: the [Scoped models](#scoped-models) restore still happens at
session start and in `install.sh`/`/sync`, which remains the path that undoes a
Gohan `pi-config` rewrite.

Pi package updates are separate. `pi update --extensions` reconciles the Pi
package sources (`npm:`/`git:`) declared in `~/.pi/agent/settings.json`; only
unpinned npm sources are updated, so version-pinned entries are skipped. That
is also how the external `pi-web-access` and `@ff-labs/pi-fff` packages update
while Gohan's shared entries are unpinned (see [Settings](#settings)); their
declarations and managed model config belong to Gohan's `pi-config` hook.
`pi update --all` runs both: Pi's package update, then the Pi binary through
Gohan.

## Scoped models

`enabledModels` in `~/.pi/agent/settings.json` is pi's scoped-model list: the
set Ctrl+P cycles and the "scoped" tab of `/model`. Every model from the
providers in `~/.pi/agent/models.json` stays selectable in the "all" tab —
scoping only narrows the fast-pick subset. `settings.base.json` deliberately
doesn't define it.

The source of truth is `private/ai/shared/pi/models.json`
(`{"enabledModels": ["provider/model:level", ...]}`). A default restore resolves
its exact versioned anchors against the local `~/.pi/agent/models.json` catalog.
`--resolve` accepts provider/ID strings from Pi's live registry on stdin and
returns the resolved scope, exact startup anchor mappings, and any promoted
default; `--save` uses those mappings for scope deltas, then materializes
settings from the live registry. Startup/reload may send `{available, catalog}`
for a read-only recovery preflight, then apply once after registry refresh using
the original default snapshot.

Anchors are floors: a selection advances only to a newer numeric version of the
same provider, family, and variant (flash-priority stays distinct from regular
GLM); older-only and unrecognized IDs stay exact. The private overlay is not
rewritten by automatic upgrades. Removing a live selection removes only its
exact mapped anchors; unseen anchors are preserved, while anchors converged on
one live version are removed together. Partial restores adopt models available
from the current scope or registry; all-unresolved scopes, failed adoptions,
and explicit `pi --models` sessions are barred from saving.

At startup or reload, a scoped ID missing from the local model catalog triggers
one direct `update-pi-config` attempt per hour, tracked under the user's Pi
cache. Pi's registry is refreshed and the scope is reapplied even if the update
or refresh fails; unresolved models then remain anchored and are never saved
away.

Entries must be exact `provider/model[:level]` refs — no globs or fuzzy ids,
which `apply-models.sh` rejects. pi itself also accepts those forms, but a
removed glob can't be identified on another machine.

The extension saves deltas from the live session scope, not `settings.json`,
which Gohan's `pi-config` hook may widen. It applies the resolved subset in
place; `/scoped-models` changes persist across session ends without dropping
other machines' unavailable anchors. A removal deletes only exact anchors
mapped to the removed live ID; unseen anchors of the same family remain.

On a fresh implicit startup or new session, it switches only a promoted saved
default. If Pi's old default disappeared, it switches only when the active model
is the first pre-restore scoped model (or the registry's first model when the
scope was empty). It leaves unrelated active models alone. Explicit `--model`,
`--models`, reload, resume, fork, and sessions with message history do not
switch the active model.

pi's own `/scoped-models` persist writes bare `provider/model` ids without the
thinking level; because saves are deltas, untouched entries keep their `:high`
and the next restore puts the levels back into `settings.json`.

`enabledModels` is read at startup, so the extension applies the overlay to the
live session there; editing the overlay mid-session takes effect on `/reload`
(and on `/new`, `/resume`, `/fork`, which re-read it). `install.sh` and `/sync`
restore it too, so a fresh machine is right on its first launch.

## Install

```bash
~/dotfiles/ai/pi/install.sh
```

Idempotent: symlinks each `themes/*.json` into `~/.pi/agent/themes/` (existing
non-symlink files are backed up to `.bak`). Then pick the theme via `/settings`
in pi. Edits to the active theme hot-reload — tweak the JSON and watch it change
live in the TUI.
