# AGENTS.md staleness audit

Audit of the repo `AGENTS.md` against the source, run on task `e44e6` against
`main` at `ac29074`. Outcome: **152 bullets -> 149**, and one whole section
(`Dark theme`) that was actively wrong and is now a theme contract.

Read this document two ways:

- as the map for the follow-up **compression** card - the last sections list what
  is verbose-but-true and what was already verified, so the audit is not paid
  for twice;
- as the evidence trail for the rewrites - every verdict was checked against the
  file named in the evidence column, never against the prose that was there.

**Anchor, do not line-number.** Every entry below is keyed on the first few
words of the bullet, because line numbers moved during this edit and will move
again.

## Method

1. `git log --oneline -30` to see what landed after each bullet was written.
2. The suspect clusters from the card first: dead symlinks, interruption,
   auto-review, markdown streaming, chat scroll pin, webhooks, SDK names, vitest.
3. Then every bullet that names a file, module, function, constant or test
   (`grep` for existence - 2 false positives only: `src/components/ui/` written
   without the `web-ui/` prefix) and every falsifiable claim (defaults, clamps,
   wire formats, counts).
4. `pnpm run check:links` because two bullets describe it: clean here, and this
   worktree's `node_modules` is a real 1.1 GB directory rather than a symlink -
   which is exactly what makes the old dead-symlink explanation historical.

## Rewrites

| Anchor (first words) | Change | Why |
| --- | --- | --- |
| In `web-ui`, prefer `react-use` hooks | rewritten | path was `@/kanban/utils/react-use`; nothing imports it, 26 files import `@/utils/react-use` |
| `Custom UI primitives live in` | rewritten | list predated `context-menu`, `dropdown-menu`, `settings-switch`, `bottom-sheet`, `menu-sections` |
| `Design tokens (defined in globals.css @theme` | rewritten | missing `divider`, `accent-fg`, the `accent-2` family and `status-violet/rose/cyan/lime`; now says the hexes are the default theme's |
| `Dark theme` (heading) | replaced by `Themes` | "the app is always in dark theme" has been false since `2b80698`: `web-ui/src/hooks/use-theme.ts` ships 12 theme ids (5 of them light/high-contrast), persisted as `kanban.theme` and applied as `data-theme` on `<html>` |
| `Kanban's native Cline agent is powered by` | rewritten | `@cline/llms` is **transitive** - `package.json` declares only `@cline/core` and `@cline/shared`, so "inspect those packages" pointed at a path that does not exist |
| `pnpm test` is deliberately the FAST path | rewritten | dropped "~603 tests / ~5s", which drifts on every commit |
| `Interruption is never completion` | rewritten | Done no longer always deletes: `keepTaskWorktreesOnDone` (`57925ec`, default off) |
| `A card's column and its session are two files` | rewritten | same Done clause, in the list of exempt columns |
| `Linked-task auto-start (a review -> Done task` | rewritten | `use-linked-backlog-task-actions.ts` owns linking and trash flows too, so "only requests notification permission" understated it |
| `The board's Start path may never end silently` | rewritten | removed the planning tail "its remaining flow fixes belong to the restore card" (that work landed in `8a3a3ff`) |
| `Static web assets are cached and compressed` | rewritten | removed "the build output itself belongs to the minification card" (`5550e47`); the copy is `copyWebUi` in `scripts/build.mjs`, deliberately dotfile-skipping like the old `cp -r` |
| A `src/core/*` module can be imported by browser code | rewritten | the three files are not identical: `tsconfig.json` also aliases type-only targets (`@runtime-trpc` is `import type`), `vite.config.ts` and `vitest.config.ts` are the identical pair |
| There must be exactly one installed copy of `vitest` | rewritten (2,609 -> ~1,150 chars) | narrative about two copies -> the pin, the symptom in one sentence, realpath verification, the tripwire |
| A `TS2607`/`TS2786` cluster | rewritten | trimmed, every diagnostic tell kept (`traceResolution`, `skipLibCheck`, the terminal `Cannot find module .../vitest.mjs`) |
| `That dead-link family has a specific trigger` | rewritten | history collapsed to two sentences; a pnpm task worktree now owns real `node_modules` |
| The repair procedure is `pnpm run check:links` | **new** | absorbs the `.bin` shim hunt, the relink rule and the raw fallback scan into one bullet |
| `That corruption family is legacy` | **new** | absorbs the `--filter`/symlink trap and the `preinstall` + `verifyDepsBeforeRun` hardening |

## Bullets that were dropped

Five bullets disappeared; four were merges, one was a retired workaround.

1. **The same dead-symlink family also lives *outside* ...** -> merged into the new
   repair-procedure bullet. Survived: the `npx vitest` -> `Cannot find module ...
   /web-ui/node_modules/vitest/vitest.mjs` failure (moved into the `TS2607` bullet),
   the one-by-one relink rule, "never
   `rm -rf` inside a symlinked `node_modules`", the recursive `find` scan.
2. **`Dead worktree links also hide *outside* symlinks entirely`** -> merged into
   the same bullet (`(a)`). Survived: `.bin` entries are regular files, the
   `grep -rl 'cline/worktrees'` hunt, the `# cmd-shim-target=` textual fix, and
   "`pnpm install --frozen-lockfile` even `--force` leaves shims alone".
3. **`pnpm --filter <pkg> run <script>` (that is, `pnpm run web:test` /
   `web:typecheck`) fails with `ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`** -> merged into
   `That corruption family is legacy` (`(a)`).
4. **`pnpm --filter <pkg> run <script>` in a provisioned worktree is worse**
   -> merged into the same bullet, and its central claim was **wrong**: it said
   "the repo sets no `verify-deps-before-run`", while `pnpm-workspace.yaml` sets
   `verifyDepsBeforeRun: false`. The surviving fact is that the implicit install
   is config-prevented; only the `--filter`/symlink failure remains, and only
   owning the tree fixes that.
5. **A web-ui test file that fails at its *top-level* `describe(...)`** ->
   dropped. Its symptom is one sentence inside the surviving vitest bullet, and
   its advice ("regroup into nested `describe` blocks") is explicitly retired.

Net bullet arithmetic: 152 - 3 (six dead-symlink bullets collapsed to three) - 1
(vitest narrative) + 1 (`Themes` gained a bullet when the three "always dark"
bullets became four) = 149.

## Verified clean - do not re-audit

These were checked line by line and needed no edit. Evidence is given so a later
reader can spot-check instead of repeating the work.

- **`Interruption is never completion`** - `src/server/startup-session-reconciler.ts`
  and `src/server/shutdown-coordinator.ts` (`persistInterruptedSessions`) both
  write `state: "interrupted"` + `reviewReason: "interrupted"` and pass the board
  through untouched. Shape is
  `runtimeTaskSessionInterruptionSchema` (`src/core/api-contract.ts`):
  `{interruptedAt, cause: runtime_restart|runtime_shutdown, previousState,
  worktreeRetained}`. The notification is the reused `task_ready_for_review`
  frame with `reason: "interrupted"` (`sendTaskNeedsAttention`, plus
  `replayInterruptedTaskNotices` for a fresh client). `skipTrashWorkflow`
  survives only as the trash-move flag in `use-programmatic-card-moves.ts`. No
  web-ui effect moves an interrupted card.
- **Auto-review** - `use-review-auto-actions` / `useReviewAutoActions`: zero
  hits. `web-ui/src/hooks/use-review-ready-notifications.ts` is notifications
  only. `src/server/auto-review-reconciler.ts` owns arming and evidence-based
  completion (`probe.headCommit !== pendingGitAction.headCommitAtRequest`), runs
  every 5 s, and reads through `loadWorkspaceBoardById` (no subprocess).
- **Markdown streaming** - `cline-markdown-content.tsx` is
  `memo(areMarkdownContentPropsEqual)` + `useThrottledValue(...,
  CLINE_MARKDOWN_CONTENT_THROTTLE_MS = 100)` + `useMemo` on the throttled text;
  `use-throttled-value.ts` does not spend its leading edge on mount and always
  flushes on the trailing edge. No bullet of ours describes a per-delta parse.
  Reasoning is `code-text.tsx` (`closed` gate before Prism, `CodeTextField` memo)
  fed by `code-text-segments.ts` over `fence-analysis.ts`.
- **Chat scroll pin** - `chat-scroll-pin.ts`: `CHAT_SCROLL_PIN_EPSILON_PX = 8`,
  `resolveChatFollowOutput(pinned)` takes **no** geometry argument,
  `shouldReanchorChatToBottom` covers shrink and growth-that-outran-follow,
  `use-chat-scroll-pin.ts` wires wheel `deltaY < 0`, a touch drag that lowers
  `scrollTop`, `PageUp`/`Home`, and `attachScroller`.
- **Webhooks** - endpoints and plaintext secret live in the **global** config
  (`src/core/webhooks.ts` header; `migrateLegacyProjectWebhooks` logs ids only);
  there is still no registration sub-router (`src/trpc/runtime-api.ts`:
  `getWebhookStatuses`, `testWebhook`, plus `invalidateEndpoints` on save);
  `src/server/webhook-signature.ts` is `sha256=<hex>` over
  `${timestamp}.${rawBody}`; `webhook-dispatcher.ts` tracks
  `consecutiveFailures`/`disabledReason`.
- **SDK package names** - the only `@clinebot/` mention already says the old
  scope is gone and `@cline/*` 0.2.x is current, so nothing needed marking as
  "in transition".
- **vitest single install** - `pnpm-workspace.yaml` carries the
  `@opentelemetry/api` pin in `overrides`, and
  `test/utilities/vitest-single-install.test.ts` reads only the committed
  lockfile. Re-verified with `check:links` and a realpath check.

## Compression candidates (true as written - do not re-verify, only shorten)

These are accurate but long. All were re-checked during this audit, so the
compression pass can cut them without re-deriving anything. Listed by anchor:

- `Terminal viewer backpressure is bounded by three independent layers` - three
  bullets of flow-control design (this one, `Mid-stream re-restores are why
  restore generations exist`, `Test shape for that code: the state machines`).
  The injectable-option inventory alone is most of the length.
- `The global agent-session cap` and `A start that does not fit is **queued, not
  refused**` - two long bullets that overlap on "every start path funnels through
  `startWorkspaceTaskSession`".
- `The board's Start path may never end silently` - four interlocking pieces,
  each with its own failure story.
- `A board card's actions live in exactly one place` - the two-surface rule plus
  three traps (armed draft, pointer-events rule, focus restore).
- `The Cline chat transcript's "follow new output" behaviour` - pin rules,
  re-anchor rules, shrink compensation and the collapse deferral in one bullet.
- The three markdown bullets: **A fenced code block rendered by `ClineMarkdownContent`**,
  **The reasoning block deliberately does not go through ...**, **Assistant text still goes
  through ...** - each ends in a paragraph of Chromium measurements.
- `Static web assets are cached and compressed in four small pieces` - four
  modules plus three load-bearing constraints plus benchmark numbers.
- `Project-scoped config is split by **who writes the file**` and `New-task
  defaults (plan mode, auto-review enabled/mode, ...)` - policy/local overlay,
  then the legacy-localStorage migration.
- `Worktree preparation has a project-configured hook` and `That install is now
  the *default* preparation for a pnpm repo` - ordering, stamps, fallback and the
  pnpm settings lore.
- `A task worktree that disappears under a running session` and `pnpm run rebuild`
  (`scripts/rebuild.mjs`) - both accurate, both long.

## Data points that drift (re-measure before quoting)

These are honest measurements from the day they were taken, not invariants:

| Claim | Where | Re-measure |
| --- | --- | --- |
| `21.3 s` install, `6.2 MB` unique bytes, `du ≈ 1.7 GB` | `That install is now the *default* preparation` | time `pnpm install --frozen-lockfile --offline` in a fresh worktree. This worktree reports `du -sh node_modules` = **1.1 GB**, so even the "wrong number to quote" figure has moved. |
| `a pnpm worktree install is ~20 s` | `The board's Start path may never end silently` | same measurement. |
| `~9-10 s per boot` (tsx) vs `~1.5-2 s` (bundle) | `Integration tests spawn the CLI through` | re-run one integration file with and without `.test-artifacts/cli/cli.js`. |
| `14 boots across 11 tests` | `pnpm test` is deliberately the FAST path | count scenarios in `test/integration/runtime-state-stream.integration.test.ts`. |
| brotli `q5 = 740 KB in 191 ms`, `q9`, `q11 = 13 s` | `Static web assets are cached and compressed` | `getCompressedAssetBytes` timings on the current bundle. |
| Chromium geometry: `496/602 client vs 2400 scroll`, `2294px in 610px`, `clientWidth === scrollWidth === 640` | the three markdown bullets | re-render the harness; jsdom cannot answer these. |

## Features found undocumented (not fixed here - correctness, not coverage)

- **`keepTaskWorktreesOnDone`** (`57925ec`): Done may *retain* the worktree.
  This audit only added a clause where the old claim lived (`Interruption is
  never completion`, `A card's column and its session are two files`). The
  feature itself - `decideTaskWorktreeCleanup`, discovery via
  `listRetainedTaskWorktrees`, `cleanupRetainedTaskWorktrees` refusing a dirty
  tree unless `confirmDirty`, the `explicit` override, the startup scan in
  `reconcileStartupWorkspaceSessions` - has no bullet of its own.
- **`allowedHosts`** (`1e04711`): the opt-in Host/Origin allow-list for a tunnel
  is absent from `AGENTS.md` entirely.
- **Diff context radius** (`22c9318`): unlike `terminalScrollbackLines` and
  `taskTitleMaxChars` (global config, documented), the diff context radius is a
  **per-browser** view preference (`web-ui/src/components/shared/diff-view-preferences.ts`,
  `LocalStorageKey.DiffContextRadius`). Nothing says so, which invites putting it
  in `~/.cline/kanban/config.json` where it would do nothing.
- **Webhook endpoint caching**: `invalidateEndpoints` exists because the
  dispatcher caches the endpoint list briefly; a save has to poke it.

## Validation of this change

Docs-only, so the card's gate was:

- `pnpm run format:check` - all matched files correct (note: `oxfmt` does not
  cover `AGENTS.md` or `.plan/`, so this proves nothing about these files).
- `pnpm run lint` - 0 warnings, 0 errors.
- `pnpm run check:links` - `no dead symlinks in 3 node_modules tree(s) (67555
  entries, 3073 symlinks)`.

Not run, deliberately: `typecheck`, `test:fast`, `test:integration`, `web:test` -
no code changed, and `AGENTS.md` is not an input to any of them.

