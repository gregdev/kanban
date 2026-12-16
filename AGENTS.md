# Kanban AGENTS.md
Non-obvious tribal knowledge only: add when the user had to intervene, several attempts were needed, or a change touched files you would not have guessed. Skip anything a few files would tell you.
**Size budget:** one claim per bullet, 40 words max, one line of code max, and grep this file first. Anything longer, or any narrative, goes in [docs/internals.md](./docs/internals.md) - the long form of this file, grouped under the same headings - with a one-line pointer here.

## Checks before reporting done
- Gate: `pnpm run lint`, `format:check`, `typecheck`, `test:fast`; add `test:integration` for server/runtime/session changes, and `check:links` after any install.
- `web:test` only when the diff can reach the bundle: `web-ui/**`, the root `package.json`/lockfile, or a `src/**` module the `@runtime-*` aliases pull in transitively. Decide from `git diff --name-only`; name the skip.
- Use `pnpm run format`, not hand-edits. Report the checks you ran and the commit SHA, and flag failures that are pre-existing on `main` rather than fixing or hiding them.

## Code conventions
- No `any`; prefer SDK types, helpers and model metadata over local redefinitions, and never fix a type error by downgrading a dependency - upgrade it. In `web-ui` prefer `react-use` via `@/utils/react-use`.
- Top-level imports only: no inline `await import()` and no `import("pkg").Type` in type positions.
- Never commit unless the user asks. Read an issue with `gh issue view <n> --json title,body,comments,labels,state` (every comment) and close it with `fixes #<n>`.
- `web-ui` styling: Tailwind utilities over custom CSS, and token utilities (`bg-surface-*`, `text-text-primary`, `text-accent`, `text-status-*`) over hardcoded hex. No `dark:` prefixes - a theme is a `data-theme` token override.

## Build, dependencies and tooling
- Keep `minify: "terser"` in `web-ui/vite.config.ts`: esbuild's minifier mis-compiles xterm 6's DECRQM `requestMode`, so the first `ESC [ ? 2026 $ p` a TUI sends throws. `pnpm run build` runs `scripts/verify-web-xterm-bundle.mjs`.
- `pnpm run rebuild` builds into `.rebuild/staging-<pid>` and swaps that into `dist/` afterwards, because an in-place `build` starts with `rm -rf dist` and 404s every reload. Run it from the checkout that owns `dist`.
- That same script remembers a successful `--restart-cmd`/`KANBAN_RESTART_CMD` in `.cline/kanban/rebuild.local.json` (flag > env > file), so a later plain run prints `(remembered)`; `--show`/`--forget` inspect and clear it without building.
- A `src/core/*` import in browser code needs a `@runtime-*` alias in three files: `web-ui/vite.config.ts`, `web-ui/vitest.config.ts` (it does not inherit the first) and `web-ui/tsconfig.json`. A missing vitest entry fails only at test time.
- Dead symlinks: `pnpm run check:links --fix` repairs them, but `.bin` shims bake the target into `# cmd-shim-target=`, and a symlinked `node_modules` must never be `rm -rf`'d. An in-worktree install is blocked by `scripts/guard-worktree-install.mjs` (`KANBAN_ALLOW_WORKTREE_INSTALL=1` escapes).
- A `TS2607`/`TS2786` cluster plus implicit-`any` on library callbacks means a library's React typings vanished through a broken link, not that the code is wrong. `tsc --traceResolution` showing `react/index.js` is the tell.
- One `vitest` per workspace: `@opentelemetry/api: 1.9.1` is pinned in `pnpm-workspace.yaml` `overrides`. Peer drift installs a second copy and fails collection at a top-level `describe` - do not bisect test bodies. Detail: `docs/internals.md`.

## Worktrees and task lifecycle
- `worktreeSetup` runs after `syncIgnoredPathsIntoWorktree` and before the agent, stamped `pending` then `completed` in `.git/kanban-worktree-setup/<taskId>.json`; a worktree with no stamp predates the feature and is never set up.
- A pnpm worktree owns real `node_modules` (`pnpm install --frozen-lockfile --offline`); only the built-in default falls back to mirroring dependency symlinks on failure, as a `warning`, because a cold store must not block a card.
- Interruption is never completion: startup and shutdown reconciliation mark `running` as `interrupted` and leave the card where it was - never Done, never a worktree delete. `awaiting_review` is at-rest and untouched.
- A native Cline turn snapshots `refs/kanban/checkpoints/<base64(taskId)>/turn/<n>` before it runs. That ref holds work that never reached `main`, so branch it as `recover/<taskId>` before clearing trash.
- Restore may only return silently for `tryProgrammaticCardMove(...) === "started"`; drop the stale summary first (`forgetStaleTaskSessionSummary` - a Done card can claim `running` with `pid: null`) and prove the worktree exists on both sides.
- Linked-task auto-start entry points: `workspace.saveState`, CLI `task done`, and auto-review reconciler completion; wiring comes from `createRuntimeStartReadyDependentTasksDependencies`. The UI must never start dependents - the server needs them still in `backlog` to compute the diff.
- `kanban task move --to` is canonical transitions, never a column write: `in_progress` delegates to `startTask`, `done`/`trash` to `trashTask`, `review` writes the column only. `backlog` needs `--force` while a session is live.
- `maxConcurrentTaskSessions` (`0` = unlimited) is enforced only by `startWorkspaceTaskSession`; a start that does not fit is queued in `queued-task-starts.json`, swept 250ms after a session leaves `running`, expiring at `queuedTaskStartMaxAgeHours` (1..168, default 24).
- The board's Start path may never end silently: bounded retries then a non-animated fallback, a `PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS` watchdog, a `describeTaskStartSkipMessage` toast, and a refusal to restart a live session.
- `getLinkedTaskQueue` returns both directions in one pass and `kanban-board.tsx` memoises the pair once. A backlog prerequisite can gate a dependent but never makes it "Up next".
- The session is authoritative: `src/core/task-session-column.ts` forces In Progress for `running` and Review for `awaiting_review`, in `saveState` and at startup. Done, and Review under `running`, are exempt.
- Transcripts are pruned by `src/state/session-retention.ts` + `src/server/transcript-retention.ts` under `transcriptRetentionDays` (`0` = keep forever). Orphan directories and live sessions are reported, never deleted.
- The dependency handoff note resolves the prerequisite commit with `git log <baseRef> --grep=<taskId> --fixed-strings`, never the worktree HEAD - the choreography cherry-picks, so that sha is not an ancestor.

## The Cline SDK boundary
- Kanban's Cline agent runs on installed `@cline/core` + `@cline/shared` plus `src/cline-sdk/`; `@cline/llms` is transitive (inspect it under `node_modules/.pnpm/@cline+llms@...`). `@clinebot/*` is gone and several exports moved.
- SDK `run_commands` is hard-coded to 30s and has no setting: Kanban rebuilds it via `createDefaultTools({cwd, bashTimeoutMs})` from `agentCommandTimeoutSec` and registers it last in `extraTools`, where the last name wins.
- Compaction is off unless the session config sets `compaction.enabled`; Kanban always passes it, defaulting to enabled + `agentic`. The SDK owns the fixed 0.95 trigger, so a `thresholdRatio` setting would be ignored.
- Compaction arrives as `notice` events with `reason: "auto_compaction"`, never `status`; up to three phases share that reason, so render only `started` and dedupe against the last transcript line.
- A queued prompt only looks delivered when handed over: mark `meta.deliveryState: "pending"`, clear it on `pending_prompt_submitted`, and correlate FIFO - the SDK's prompt is not the stored text, since slash commands expand.
- Stop must mark pending prompts `canceled` and drain the queue itself: SDK `abort()` only discards while a drain is in flight, and `scheduleDrain` reruns on the next enqueue.
- `Retrying: N tool call(s) failed: ...` is the SDK mistake-tracker diagnostic; `src/cline-sdk/cline-retry-notice.ts` summarizes it. A call whose arguments failed `JSON.parse` is skipped before hooks, so only `afterTool` can repair it.
- A vanished worktree makes every Cline command fail with `spawn /bin/bash ENOENT`; require ENOENT *and* a gone cwd, then rebuild `run_commands`/`read_files` so the model gets a diagnosis, not "the shell is dead".
- Native Cline summaries are owned by `ClineTaskSessionService`; never hydrate `agentId: "cline"` summaries into the PTY manager, where a stale one overrides the live service for the rest of the process.
- The auto-review reconciler lazily gets a Cline session service and rebinds the persisted session before arming; a browser request must not be needed after a restart.
- Token and cost usage rides on the session summary, never the card (`saveState` is written from the browser). Accumulate the event's *deltas*: its `total*` fields reset when a turn restarts and would move the number backwards.
- The context window comes from the SDK catalog (`resolveSdkModelContextWindowTokens`); an unknown model keeps `contextWindowTokens: null`. No local window or price tables; cost `0` means unresolved, so omit the row.
- The inherited PATH is the single source of truth for detecting and spawning agents; extend `src/config/agent-runtime-env.ts` instead of spawning an interactive shell, which can freeze the runtime under `conda`/`nvm`.

## Board and card behaviour
- A card's actions live in one spec, `cardActionSections` in `board-card.tsx`, rendered by both `ContextMenuArea` and the `MoreVertical` dropdown through `menu-sections.tsx`. Never add an item to one surface only. Detail: `docs/internals.md`.
- Link mode: `onClick` must select the link target *before* its `closest("button, ...")` guard, which is why `globals.css` disables pointer events on card buttons. An armed draft must not draw the free-pointer arrow.
- `BoardCard` is `React.memo`-ized, so every prop must stay reference-stable: `useLatestRef`/`useStableCallback` instead of a `useCallback` closing over `board`, one `onClick(card)` per column, `reuseUnchangedLinkedTaskQueue`.
- dnd already refuses to start a drag on `button`/`input`/etc. Do not add `disableInteractiveElementBlocking` - that opts every control on the card back into dragging.
- The expanded agent sidebar floats over the board, so `ProjectNavigationPanel` must keep its `kanban-agent-layout-spacer` mounted until the transition ends or the `flex: 1 1 0` columns jump.
- Narrow viewports are one breakpoint (`useIsMobileViewport`) and one store. Pinch-zoom must call `setTerminalFontSize()`, never mutate xterm options or style `.xterm`; narrow diffs persist `kanban.diff-view-mode`, default unified.
- Radix opens on `pointerdown` (so `element.click()` leaves menus closed) and tooltip content exists only once open (`element.focus()`, then wait past `delayDuration` 400ms). `board-card.tsx` needs `TooltipProvider` in tests - add it, never mock.
- A `404 Unknown workspace ID` usually means resolution failed: keep `loadWorkspaceScopeById` lock-free and git-free. `loadWorkspaceState` runs four `spawnSync("git")` calls, so pollers use `loadWorkspaceBoardById`.
- `runtime-state-hub.ts` sends `snapshot` before registering the socket, so a broadcast right after it can be dropped; tests probe with `broadcastTaskReadyForReview` until a frame lands instead of sleeping.

## Chat and terminal UI
- Chat following is user intent, not geometry: only a gesture unpins, geometry re-pins within `CHAT_SCROLL_PIN_EPSILON_PX` (8), and `resolveChatFollowOutput(pinned)` takes no geometry. Re-anchor a growth frame; a shrink needs `scrollToIndex("LAST", align: "end")`.
- Bubble width belongs to the bubble (`w-fit max-w-[85%]`), never the transcript row: making the shared row a flex container stops wide `<pre>`/tables shrinking and pushes the transcript sideways.
- A fenced block in `ClineMarkdownContent` is exactly one `<pre class="kb-markdown-code">`, owned by the `pre` renderer; `code` is inline only. An unlabelled fence has no `language-` class, so detection must happen on `pre`.
- The reasoning block skips markdown (`CodeText` over `splitCodeText`) because it re-renders per delta; a fence is Prism-highlighted only once its closer arrives, and `CodeTextField` is memoised on language/code/closed.
- Assistant text is `React.memo`-ed on `content` and throttled (`useThrottledValue`, 100ms) with a `useMemo` tree keyed on the throttled text. `useDeferredValue` cannot help: the remark parse runs inside one render.
- One Prism palette in `globals.css` scoped `:is(.kb-diff-text, .kb-markdown-code)`, and `prism-languages.ts` must import `prismjs` first. Diff rows highlight lazily per row, never eagerly (352ms -> 36ms); `.vue` resolves per line, so cache by side.
- Both composers are CodeMirror and share `web-ui/src/components/prompt-composer/`; put behaviour there. `analyzeFenceLines` is a deliberate CommonMark subset, and `Decoration.replace({block: true})` throws in a plugin.
- Composer keys need `Prec.high` to beat `defaultKeymap`, host policy belongs in `Prec.highest(EditorView.domEventHandlers(...))`, and printable-character policy in `EditorView.inputHandler` - keymaps miss IME and multi-character inserts.
- A persistent terminal must reopen its whole per-viewer socket pair: `ws-server.ts` only re-sends the `restore` snapshot when the control socket connects, so an IO-only reconnect waits forever.
- Backpressure is three layers: heartbeat on both sockets (30s, 2 misses), an ack-stall watchdog, and a per-viewer pause budget (512 KiB / 2s) that re-restores rather than evicts. Past `maxConsecutiveForcedRestores` the viewer is evicted as `restore_loop`.
- Terminal typography is per-browser (`kanban.terminal-*`) and applied by mutating `terminal.options` via `terminal-typography.ts`; styling `.xterm` with CSS desynchronises the cursor grid from the PTY.
- Never early-return a full-page fallback from `App.tsx` on a runtime disconnect: it unmounts every composer and terminal. Keep the shell and show `RuntimeDisconnectedFallback variant="overlay"`; drafts persist in `text-drafts.ts`.

## Config and deployment
- `kanban.project.json` is tracked policy the runtime only reads; `.cline/kanban/config.json` is gitignored local state it rewrites, resolved `local ?? policy ?? default`. Task defaults are per project, and `null` triggers the one-time legacy-localStorage migration.
- Save-time conversions belong in `advanced-settings-draft.ts`, not the settings dialog. An empty compaction field stays `null` (never `0`), and `agentEnv` values are secrets, so render them as `type="password"`.
- Webhooks are global-config only, emitted by `runtime-state-hub.ts` and never `saveState`: bounded queue, 5s abort, exponential backoff, auto-disable. `X-Kanban-Signature` signs `<unix-seconds>.<raw body>`.
- `terminalScrollbackLines` (default 10_000, clamp 1_000..200_000) is read when a mirror is built and reaches the client in the `restore` frame. `taskTitleMaxChars` (80, 40..200) is module-scoped in `task-title.ts` because its zod transform cannot await config.
- Static assets: 8-character hash detection, `Vary: Accept-Encoding` on every response, `index.html` `no-store`, async brotli q5 behind a promise cache. Behind Cloudflare Access the manifest needs `crossorigin="use-credentials"` and must never be precached.
- A `kanban` launch that finds the runtime already listening must not open a tab (`tryReuseExistingServer` only prints `Project URL: ...`), or an agent-spawned `kanban` pops one mid-task. The runtime default port is 3484.
- `motion-reduce:animate-none` cannot beat `data-[state=closed]:animate-...`, so write `motion-reduce:animate-none!`; verify in the built CSS, which jsdom never applies.

## Tests
- `pnpm test` is deliberately `test:fast` and excludes `test/integration`; do not "restore" it to `vitest run`. `check`/`prepublishOnly` use `test:all`, so publishing still covers integration.
- Integration tests run a prebuilt bundle (`.test-artifacts/cli/cli.js`, built once per run) and only fall back to `tsx`, which retransforms the graph per boot. The bundle must stay two directories below the root and out of `dist/`.
- Splitting a slow integration file makes it slower: vitest sizes `maxWorkers` from CPU count, so cold starts stay serial, and `concurrent: true` measured worse. Stray `src/cli.ts` servers from a failed run poison the next one.
- If CI hangs on Node 22 after the tests look finished, suspect a live subprocess or an SDK-host startup path, not a slow body; `.plan/docs/node22-ci-hanging-tests-investigation.md` records what was already ruled out.
- Terminal state machines are unit-tested with fake timers, but `test/runtime/terminal/ws-server.test.ts` keeps real timers and injects tiny budgets, because its wait helpers need real `setTimeout`. `autoPong: false` simulates a dead peer.
- CodeMirror needs `getClientRects`/`getBoundingClientRect`/`ResizeObserver` stubs in `web-ui/vitest.setup.ts` (a missing `Range.getClientRects` surfaces as an unhandled error in another file), and synthetic key events need `keyCode`.
