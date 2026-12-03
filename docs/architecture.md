# Architecture Overview

Kanban is a local Node runtime plus a React app for running many coding-agent tasks in parallel.

There are three big ideas to hold in your head:

1. The browser is mostly a control surface. It renders state, sends commands, and reacts to live updates.
2. The local runtime is the source of truth for projects, worktrees, sessions, git operations, and streaming state.
3. There are two different agent execution paths:
   - most agents run as PTY-backed CLI processes
   - Cline runs through a native SDK-backed chat runtime

If you remember nothing else, remember this:

- PTY-backed agents are process-oriented
- Cline is session-oriented
- the backend coordinates both through one runtime API and one state stream

## System Diagram

```text
+----------------------------------------------------------------------------------+
| Browser UI                                                                       |
| web-ui/src                                                                       |
|                                                                                  |
| App.tsx, hooks/, components/, runtime/, terminal/                               |
+---------------------------------------+------------------------------------------+
                                        |
                                        | TRPC requests and websocket updates
                                        v
+----------------------------------------------------------------------------------+
| Local Runtime                                                                    |
| src/                                                                             |
|                                                                                  |
| trpc/app-router.ts, trpc/runtime-api.ts, server/runtime-state-hub.ts             |
+-------------------------------+--------------------------------+------------------+
                                |                                |
                                |                                |
                                v                                v
+-------------------------------+--+          +------------------+-------------------+
| PTY Runtime                      |          | Native Cline Integration             |
| src/terminal/                    |          | src/cline-sdk/                       |
|                                  |          |                                      |
| agent-registry.ts                |          | cline-provider-service.ts            |
| session-manager.ts               |          | cline-task-session-service.ts        |
| pty-session.ts                   |          | cline-session-runtime.ts             |
+-------------------------------+--+          | cline-message-repository.ts         |
                                |             | cline-event-adapter.ts              |
                                |             +------------------+-------------------+
                                |                                |
                                v                                v
+-------------------------------+--+          +------------------+-------------------+
| Worktrees and shell processes    |          | Published Cline SDK packages        |
| per-task cwd, CLI agents, shell  |          | `@clinebot/core`, `@clinebot/agents`, `@clinebot/llms` |
+----------------------------------+          | provider store, session host,       |
                                              | session artifact persistence         |
                                              +--------------------------------------+
```

## Request and Stream Diagram

```text
User action in UI
    |
    v
component
    |
    v
hook or runtime query helper
    |
    v
TRPC client
    |
    v
app-router.ts
    |
    v
runtime-api.ts
    |
    +--> terminal/session-manager.ts for CLI-backed agents
    |
    +--> cline-task-session-service.ts for native Cline


Live runtime output
    |
    +--> terminal session summaries
    |
    +--> Cline summaries and chat messages
    |
    v
runtime-state-hub.ts
    |
    v
websocket stream
    |
    v
browser runtime state hooks
    |
    v
board, detail view, sidebar, and terminal panels
```

## The Mental Model

Kanban is easiest to understand if you separate it into three layers of responsibility.

The browser layer is the presentation and orchestration layer. It renders the board, detail view, settings, and terminal or chat surfaces. It also owns short-lived UI state such as panel visibility, form drafts, and optimistic message rendering.

The runtime layer is the control layer. It decides what session to start, where it should run, what worktree or workspace it belongs to, what command or SDK session should be used, and what state should be streamed back to the browser.

The execution layer is the actual agent implementation. For most agents that means a CLI process attached to a PTY. For Cline that means the published SDK packages with their own provider store, session host, and persisted session artifacts.

That split explains a lot of the architecture:

- the browser should not be the source of truth for session lifecycle
- the runtime should coordinate work, not render UI
- the Cline integration should adapt the SDK instead of copying SDK responsibilities into Kanban

## Runtime Modes

Kanban currently supports three runtime modes.

| Runtime mode | Used for | Scope | Backing implementation | Why it exists |
| --- | --- | --- | --- | --- |
| Native Cline chat | Cline | task-scoped, plus a project-scoped sidebar surface | Cline SDK session host | Cline exposes richer chat semantics, provider settings, OAuth, and persisted session history |
| CLI-backed task terminal | Claude Code, Codex, Gemini, OpenCode, Droid, and similar agents | task-scoped | PTY-backed process runtime | these agents are command-driven CLIs and already fit the terminal model well |
| Workspace shell terminal | the bottom shell panel | workspace-scoped | PTY-backed shell process | this is for manual commands in the repo, not task execution |

The crucial point is that Cline is not just "another agent command". It is a native runtime path. Treating it like a terminal process would throw away useful structure that the SDK already gives us.

## Why Cline Is Different

The codebase draws a hard line between Cline and the rest of the agent catalog.

Most agents are binaries. We launch them, stream their terminal output, watch for transitions, and kill the process when the session ends.

Cline is different because the SDK already owns several concerns that a CLI runtime does not:

- provider settings
- OAuth login and refresh
- session hosting
- persisted session history

Because of that, the architecture is intentionally split:

- Cline uses a native chat path
- other agents stay on the PTY path
- the UI still sees a shared runtime surface, but the implementation behind it differs

This is one of the most important architecture choices in the repo. If someone accidentally starts pushing Cline back toward "just another CLI", the system gets worse, not simpler.

## Core Concepts

These terms come up everywhere in the codebase.

| Concept | Meaning | Why it matters |
| --- | --- | --- |
| Workspace | an indexed git repository that Kanban has opened | most browser and runtime state is scoped to a workspace |
| Task card | a board item with a prompt, base ref, and review settings | a task is the unit of work the board cares about |
| Worktree | a per-task git worktree | most task agents run inside one |
| Task session | the live runtime attached to a task card | this may be a PTY process or a native Cline session |
| Home agent session | a synthetic, project-scoped session used by the sidebar agent surface | this lets the sidebar reuse existing runtime primitives without creating a real task card |
| Runtime summary | the small state object the board uses to know whether a session is idle, running, awaiting review, interrupted, or failed | this is the bridge between long-running agent work and the UI |

## Who Owns What

One of the biggest cleanup themes was making ownership clearer. The system is much easier to work on if every concern has one obvious owner.

| Concern | Primary owner | Notes |
| --- | --- | --- |
| board state, workspace state, review state | Kanban | this is product state, not SDK state |
| worktree lifecycle | Kanban | task worktrees are a Kanban concept |
| non-Cline process lifecycle | Kanban | the terminal runtime owns process start, resize, output, and stop |
| Cline provider settings and secrets | Cline SDK | Kanban should not mirror these back into its own runtime config |
| Cline OAuth state and refresh | Cline SDK | Kanban delegates through a provider service |
| Cline session persistence and history | Cline SDK | Kanban hydrates from SDK artifacts instead of reinventing persistence |
| mapping SDK sessions into Kanban task semantics | Kanban integration layer | this is what `src/cline-sdk/` exists to do |
| UI rendering state for detail view and sidebar | browser hooks and components | local UI state belongs in the frontend |
| live state fanout to the browser | `runtime-state-hub.ts` | the browser should react to streamed state, not poll |

If a change feels awkward, it is often because ownership is being blurred.

## Backend Architecture

The backend has a few important subsystems, each with a different job.

### TRPC layer

`app-router.ts` defines the typed contract between the browser and the runtime.

`runtime-api.ts` is the coordinator behind that contract. It should be the front door for runtime procedures, but not the place where deep session logic accumulates. A good rule of thumb is that `runtime-api.ts` should route and validate, then hand off to the terminal runtime, the Cline integration, workspace logic, config helpers, or git helpers.

### Terminal runtime

The `src/terminal/` area owns everything process-oriented:

- choosing what binary to run
- launching PTY sessions
- resizing and streaming terminal output
- translating process lifecycle into Kanban runtime summaries
- handling the workspace shell terminal

This is the path for Claude Code, Codex, Gemini, OpenCode, Droid, and any other command-driven agent.

### Native Cline integration

The `src/cline-sdk/` area is an integration layer, not just a dump of SDK calls.

Its job is to translate between Kanban concepts and SDK concepts:

- Kanban thinks in task ids, runtime summaries, and browser-facing chat messages
- the SDK thinks in provider settings, session ids, raw session events, and persisted artifacts

The integration layer exists so the rest of Kanban does not need to understand the SDK package layout or the details of provider auth and session hosting.

### Workspace and config

`src/workspace/` owns worktree creation, lookup, cleanup, and turn checkpoints.

`src/config/runtime-config.ts` owns Kanban preferences such as selected agents, shortcuts, and prompt templates. It should not become a second source of truth for Cline secrets, OAuth tokens, or SDK provider state.

Task worktrees are prepared by `src/workspace/task-worktree.ts` (submodules, ignored-path mirroring) and, when a project configures one, by `src/workspace/task-worktree-setup.ts` (a single command run once per worktree creation, plus the built-in `pnpm install --frozen-lockfile --offline` default for pnpm workspaces). The setup command runs inside `withTaskWorktreeSetupLock`, sees `KANBAN_TASK_ID` / `KANBAN_WORKTREE_PATH` / `KANBAN_REPO_PATH` / `KANBAN_BASE_REF`, and is recorded in a per-task stamp under `<repo>/.git/kanban-worktree-setup/` so a restart never repeats a finished install. While a command is configured, dependency directories (`node_modules` at any depth, plus the project's extra skip paths) are deliberately *not* symlinked into the worktree: that mirroring is what made installs corrupt the main checkout.

### State streaming

`runtime-state-hub.ts` is the central fanout point for live updates. It listens to terminal summaries, Cline summaries, Cline messages, workspace metadata, and workspace state changes, then broadcasts websocket messages that keep the browser in sync.

This is important because Kanban is not designed around browser polling. The runtime is long-lived and streams state outward.

## Frontend Architecture

The frontend is also easier to navigate if you think in responsibilities instead of folders.

`App.tsx` is the composition root. It wires together the major hooks, determines which high-level surfaces are visible, and hands state down into the board, detail view, dialogs, and terminal areas. It should not become a second runtime orchestrator.

Hooks in `web-ui/src/hooks/` are where most domain logic lives. This includes project navigation, workspace synchronization, task-session actions, review behavior, Cline chat state, and the home sidebar agent lifecycle. If you are looking for "how does this behavior actually work?", the answer is usually in a hook, not a component.

Components in `web-ui/src/components/` are mostly rendering and composition. Good frontend changes often mean moving runtime-aware logic into hooks and leaving the component to render a view model.

`web-ui/src/runtime/` holds client-side query helpers and persistence glue. One of the guardrails we now enforce is that raw workspace TRPC client creation should stay concentrated in the runtime query helpers rather than spread through arbitrary components.

## Native Cline Architecture

The native Cline stack is split into small modules because this part of the system has more moving pieces than the PTY runtime.

```text
runtime-api.ts
    |
    +--> cline-provider-service.ts
    |        |
    |        v
    |    sdk-provider-boundary.ts
    |        |
    |        v
    |    @clinebot/core and @clinebot/llms provider store, catalog, OAuth helpers
    |
    v
cline-task-session-service.ts
    |
    +--> cline-session-runtime.ts
    |        |
    |        v
    |    sdk-runtime-boundary.ts
    |        |
    |        v
    |    @clinebot/core session host and persisted session records, plus @clinebot/agents prompt helpers
    |
    +--> cline-message-repository.ts
    |        |
    |        v
    |    live in-memory messages plus hydrated SDK history
    |
    +--> cline-event-adapter.ts
             |
             v
         cline-session-state.ts
```

The useful way to think about each module is:

| Module | Role | Why it exists |
| --- | --- | --- |
| `sdk-provider-boundary.ts` | the only place that should import SDK provider and OAuth APIs directly | protects the rest of Kanban from SDK package layout details |
| `sdk-runtime-boundary.ts` | the only place that should import SDK session-host and persisted-session APIs directly | same reason, but for runtime behavior |
| `cline-provider-service.ts` | Kanban-facing service for provider settings, model catalog loading, OAuth login, and launch config resolution | keeps auth and provider policy out of `runtime-api.ts` and the UI |
| `cline-session-runtime.ts` | owns the live SDK session host plus task id to session id bindings | maps Kanban tasks onto SDK sessions |
| `cline-message-repository.ts` | stores the Kanban-side view of Cline chat state and hydrates history from SDK persistence | gives the rest of the backend one consistent chat repository shape |
| `cline-event-adapter.ts` | translates raw SDK events into Kanban mutations | isolates protocol-specific event handling |
| `cline-session-state.ts` | pure state helpers for messages and summaries | keeps low-level mutation logic reusable and testable |
| `cline-task-session-service.ts` | the task-oriented facade used by the rest of the backend | gives runtime-api.ts one place to talk to for Cline session work |

This split matters because the biggest failure mode in this area is accidental duplication:

- duplicating SDK-owned settings in Kanban config
- duplicating SDK event logic in multiple places
- duplicating chat behavior between detail view and sidebar
- duplicating direct SDK imports throughout the codebase

## Configuration and Persistence

Different state lives in different places on purpose.

| State | Where it lives | Why |
| --- | --- | --- |
| selected agent, Kanban prompt templates, agent PATH/env | global config (`~/.cline/kanban/config.json`) | these are per-instance settings |
| outbound webhook endpoints (and their secrets) | global config | per-instance integrations, not project policy |
| shortcuts, local overrides | local project config (`<project>/.cline/kanban/config.json`, gitignored) | per-machine state the app rewrites |
| new-task defaults, worktree setup (shared) | tracked policy (`<project>/kanban.project.json`) | commits by hand, so the tree stays clean |
| per-project UI or workflow state | workspace state | this is workspace-scoped product state |
| Cline provider settings, API keys, OAuth tokens | SDK-backed provider store | the SDK already owns auth and provider persistence |
| Cline session history | SDK persisted session artifacts | this allows recovery without rebuilding another persistence layer |
| task runtime summaries | Kanban runtime memory and state stream | the board needs a lightweight product-shaped summary of current work |

One very important rule falls out of that table:

Do not put Cline provider secrets or OAuth tokens back into `runtime-config.ts`.

### Project configuration: policy vs local state

A project used to have one config file (`.cline/kanban/config.json`) that held everything and was
committed. That file is runtime-written, so tracking it meant a permanently dirty working tree -
and this repo's task choreography stashes/pops pending changes in the base checkout, which is
exactly the kind of file that gets swept into a task commit. It also gave committed webhook secrets
a permanent place in git history.

So project-scoped settings are split into two files by *who writes them*:

| File | Tracked? | Written by | Holds |
| --- | --- | --- | --- |
| `kanban.project.json` (repo root) | yes | hand edits only | shared policy: `taskDefaults`, `worktreeSetup` |
| `.cline/kanban/config.json` | **no** (gitignored) | the runtime, on every settings change | local state: `shortcuts`, plus local overrides of the policy values |

Resolution order is **policy provides the default, the local file overlays it**:

```
effective = local (if set) ?? policy (if set) ?? built-in default
```

- A missing `kanban.project.json` - or one that does not set a key - therefore behaves exactly like
  the old single-file world: shortcuts still work, and new-task defaults fall back to the built-in
  defaults (with `taskDefaults: null`, which is what drives the web UI's one-time localStorage
  migration).
- The app **never writes** `kanban.project.json`. A settings save writes only the local file, so
  the tracked file cannot get dirty behind the user's back. The settings UI says which file the
  values it is showing came from.
- `.cline/kanban/config.example.json` is tracked and documents the local file's shape; copy it to
  `.cline/kanban/config.json` to seed shortcuts after cloning (the file is per machine, so it is
  never committed). A fresh clone simply starts with no shortcuts.
- Webhook endpoints moved to the global config; see [Outbound webhooks](#outbound-webhooks).

Existing clones will see `.cline/kanban/config.json` disappear when they check out the commit that
untracked it. That is expected: the runtime recreates defaults on read, so the only thing that needs
re-entering is personal shortcuts.

One rule keeps this honest: a value the *policy* supplies is never copied into the local file by an
unrelated save. Clearing a local override falls back to the policy value; the tracked file is read
only.

### Agent PATH and environment overrides

Task agents run with the environment the Kanban runtime process inherited. Detection
(`isBinaryAvailableOnPath` / `detectInstalledCommands`) deliberately inspects that same PATH
in-process instead of spawning `which`, `command -v`, or an interactive shell, so a binary that
is only reachable after shell init (`~/.zshrc`, `~/.bashrc`) looks uninstalled — which is the
intended default.

Users who need those binaries can opt in explicitly in `~/.cline/kanban/config.json`:

```json
{
  "agentPathPrepend": ["~/.local/share/pnpm/bin"],
  "agentEnv": { "PNPM_HOME": "~/.local/share/pnpm" }
}
```

- `agentPathPrepend` accepts absolute directories (a leading `~` and `$HOME` / `${HOME}` are
  expanded). Relative entries are dropped, duplicates are removed, and the directories are
  prepended to `PATH`.
- `agentEnv` adds environment variables for agent lookups and agent spawns. Only string values
  are accepted, and nothing from the parent environment is persisted into the config file.
  Session-level overrides that Kanban injects for an agent launch (hook variables and similar)
  take precedence over `agentEnv`. `agentEnv` is a plain override, so setting `PATH` there
  replaces the inherited `PATH`; use `agentPathPrepend` to add directories instead, since it is
  always prepended on top of the merged `PATH`.

Both keys are resolved by `src/config/agent-runtime-env.ts` and applied through one shared
helper, so agent detection and the PTY launch environment (`src/terminal/pty-session.ts`) always
agree. Leaving both keys unset keeps the inherited environment untouched.

GUI desktop builds separately append common tool dirs to `PATH` before starting the runtime
(`packages/desktop/src/runtime-child-env.ts`): `~/.local/bin`, `~/.local/share/pnpm`,
`~/.local/share/pnpm/bin`, `~/.cargo/bin`, `~/.bun/bin`, plus `PNPM_HOME`, `PNPM_HOME/bin`, and
`NVM_BIN` when those env vars are set.

### Native agent command timeout

The native Cline agent runs shell commands through the SDK `run_commands` tool. `@clinebot/core`
0.0.38 hard-codes a 30s timeout in both the tool wrapper and the spawned process executor, and
exposes no session-level setting for it. Kanban therefore owns the knob via
`agentCommandTimeoutSec` in `~/.cline/kanban/config.json` (also surfaced as
Settings -> General -> Command timeout when Cline is the selected agent):

```json
{
  "agentCommandTimeoutSec": 900
}
```

- Default: 300 seconds. Accepted range: 30-3600 seconds. Out-of-range or non-numeric values are
  normalized/clamped, and the default value is never written back to disk.
- `cline-task-session-service.ts` threads the value into `cline-session-runtime.ts`, which
  rebuilds `run_commands` with the SDK's own factories (`createDefaultExecutors` +
  `createDefaultTools`) and registers it through `localRuntime.extraTools`. Core composes tools as
  `[...builtins, ...extraTools]` and the agent runtime stores them in a name-keyed map, so the
  later tool shadows the builtin for both the model-facing schema and execution.
  `sdk-runtime-boundary.ts` owns that override and carries the TODO to delete it once upstream
  threads `bashTimeoutMs` through session config.
- PTY agents (claude/codex/gemini/opencode/droid/kiro) do not use this code path.

Foreground commands are still killed once the timeout elapses. Long runs should instead be started
detached and then polled:

```sh
setsid <cmd> > /tmp/<name>.log 2>&1 < /dev/null &
tail -n 50 /tmp/<name>.log
pgrep -f <name>
```

`setsid` is required: a plain `nohup ... &` job stays in the agent command's process group, and the
SDK kills that whole group on timeout. The home sidebar agent receives the same guidance in its
append system prompt.

### Outbound webhooks

Kanban can POST board and session events to an external receiver (Slack, Discord, n8n, CI, ...).
Endpoints are **per-instance integrations**, not project policy, so they live in the global config
`~/.cline/kanban/config.json` next to `agentEnv` - never in a repository file:

```json
{
  "webhooks": [
    {
      "id": "slack",
      "url": "https://hooks.example.com/services/abc",
      "events": ["task.completed", "task.ready_for_review"],
      "secret": "shared-signing-secret"
    }
  ]
}
```

- **No registration API.** Endpoints are configured by saving settings (Settings -> Project ->
  Webhooks, or a hand edit of the global config). This keeps one mutation surface and means there is
  no in-memory registry to corrupt.
- **Secrets never enter a repository.** A signing secret committed once is in history forever, and
  a tracked file the app rewrites keeps the working tree dirty. Older versions kept `webhooks` in
  the project config; a project file that still carries them is migrated into the global config on
  read, exactly once (merge by endpoint `id`, project entries winning for a shared id, project-only
  endpoints appended), and the key is removed from the project file. Only endpoint ids are logged -
  never a URL (it can embed a token) or a secret value.
- Events: `task.created`, `task.moved` (with `from`/`to` columns), `task.completed` (moved into
  Done), `task.ready_for_review`, `session.started`, `session.finished`. An empty `events` list
  subscribes to everything. `ping` is delivered only by the settings test button.
- Body: `{ event, occurredAt, workspacePath, taskId, data }`, where `data` holds the
  event-specific fields (for example `{ task, from, to }`).
- Headers: `X-Kanban-Timestamp` (unix seconds) and `X-Kanban-Signature: sha256=<hmac>` over
  `<timestamp>.<raw body>`. Receivers should reject timestamps outside their replay window before
  verifying the HMAC. Endpoints without a secret receive unsigned deliveries.
- Delivery is fire-and-forget: `src/server/webhook-dispatcher.ts` enqueues into a bounded in-memory
  queue (drop-oldest, with a logged counter), delivers on a timer with a 5 s timeout per attempt,
  backs off exponentially, and auto-disables an endpoint after repeated consecutive failures. The
  reason is surfaced in Settings -> Project -> Webhooks. Delivery state is per-process and is not
  persisted.
- Only `http:`/`https:` URLs are supported. The upstream proposal also accepted unix sockets; that
  is a deliberate omission for a local tool.

`src/server/runtime-state-hub.ts` emits the events. Board events come from the state reads the hub
already performs (never from extra work inside `workspace.saveState`), and session events from
state transitions on the session summaries it already relays. The first board read after a
restart only seeds the diff baseline.

## The Home Sidebar Agent Surface

The home sidebar agent surface is one of the less obvious parts of the architecture.

It looks like a task panel, but it is not backed by a real task card and it does not create a task worktree. Instead, the system creates a synthetic home agent session id and runs a project-scoped session behind that identity.

That design is a deliberate compromise.

It lets the sidebar reuse the same runtime primitives that already exist for task-scoped chat and terminal panels, but without pretending the sidebar is a normal task with a prompt card and a worktree-backed lifecycle.

The current behavior is:

- when the selected sidebar agent is Cline, the sidebar renders native chat
- when the selected sidebar agent is another provider, the sidebar renders a terminal panel
- the home session is keyed to the current workspace and relevant agent descriptor
- switching between Projects and Agent in the sidebar should not restart the session
- switching to a different project or materially different agent configuration should rotate the session

This is one of the places where the architecture still has a little intentional weirdness. It is not a first-class workspace-native session type yet, but it is now documented and contained.

## Main Flows

### Starting a CLI-backed task session

When the user starts a normal non-Cline task, the browser asks the runtime to start a task session. The runtime resolves the task cwd, chooses the right command, and starts a PTY-backed process inside the task worktree. As the process runs, the terminal runtime emits summary updates and terminal output. The runtime state hub then streams those updates back to the browser so the board and detail view stay live.

This is the "classic Kanban" path.

### Sending a Cline chat message

When the user sends a Cline message from the detail view or the home sidebar, the browser goes through shared Cline runtime actions instead of inventing two separate flows. The request reaches `runtime-api.ts`, which delegates to the task-oriented Cline session service. That service makes sure the right native session exists, applies chat turns to it, listens to SDK events, updates the message repository and summary state, and lets the runtime state hub stream those updates back to the browser.

The important architectural point is that detail view and sidebar are two surfaces over the same underlying Cline runtime model.

### Opening settings and changing Cline provider state

The settings dialog is split between generic Kanban settings and the Cline-specific provider flow. The browser loads provider catalog data, available models, saved provider settings, and OAuth state through a dedicated Cline controller path. The backend answers those requests through the Cline provider service, which is the layer that talks to the SDK-backed provider store.

This means the UI can stay focused on rendering and local form state while the provider service owns auth and launch configuration policy.

## Design Rules

These are the architectural rules that are most important to preserve.

- one concern should have one clear source of truth
- keep the SDK behind the Cline boundary modules
- keep `runtime-api.ts` as a coordinator, not a god file
- do not store Cline auth or provider secrets in Kanban runtime config
- prefer sharing runtime-aware hooks between detail view and sidebar instead of letting the two diverge
- treat the browser as a client of streamed runtime state, not the source of truth for long-running sessions
- when adding new agent behavior, prefer capability-oriented reasoning over sprinkling more `selectedAgentId === "cline"` checks
- because this feature area currently has zero users to migrate, prefer clean replacement over backward-compatibility scaffolding

## Enforced Boundaries

Some of the highest-value rules are enforced automatically by lint.

- only the two SDK boundary modules may import directly from `@clinebot/*`
- in the browser app, `createWorkspaceTrpcClient` is reserved for the runtime query helpers
- the raw home agent session prefix should not be duplicated in app code

These rules are intentionally narrow. They exist to protect the seams that are easiest to accidentally erode.

## Deliberate Tradeoffs

Not everything is perfectly generalized, and that is okay. Some current tradeoffs are intentional.

- the home sidebar uses a synthetic session identity instead of a first-class workspace-native session type
- some agent-selection code still branches on `"cline"` directly, even though the long-term direction is more capability-based routing
- the published SDK packages are still a real dependency boundary, so the local boundary modules matter a lot
- Cline is native chat while the rest of the catalog is still command-driven, which means some parallel abstractions are similar but not identical

The important thing is that these tradeoffs are now explicit. They are not random accidents spread through the codebase.

## Common Change Guide

When you are making a change, this table is often more useful than a file list.

| If you are changing... | Think about this first | Common mistake to avoid |
| --- | --- | --- |
| task startup for Claude Code, Codex, Gemini, OpenCode, or Droid | the PTY runtime and agent launch path | accidentally adding special logic to the Cline path |
| Cline provider settings, models, or OAuth | the Cline provider service and SDK provider boundary | storing secrets in Kanban config or duplicating OAuth policy |
| Cline message rendering or send/cancel behavior | the shared Cline hooks and task-session service | making detail view and sidebar behave differently |
| live board updates | the runtime state hub and browser stream consumers | falling back to polling or duplicating summary logic |
| home sidebar agent behavior | the synthetic home session lifecycle | treating the sidebar like a normal task with a real worktree |
| new architectural boundaries | the existing lint rules and ownership model | adding a rule that is too broad and becomes a nuisance |

## What A New Engineer Should Expect

A new engineer opening this repo will probably notice a few things quickly:

- the backend is long-lived and stateful, not a thin stateless API server
- the browser is closer to a local control client than a traditional web app
- the task system, review system, and runtime system are tightly connected
- Cline has a richer integration path than the rest of the agent catalog
- the architecture now favors clean ownership over compatibility glue because this area did not have legacy users to preserve

If you approach the code with those assumptions, the rest of the system starts to make sense much faster.
