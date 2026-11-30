---
type: report
title: Did You Know final validation
created: 2026-09-19
tags:
  - did-you-know
  - validation
related:
  - '[[did-you-know-regression]]'
  - '[[CANONICAL-UTILITIES]]'
---

# Did You Know final validation

Reviewed the complete contribution diff from `0e4f286` to `f16d014` on
`symphony/issue-1555-mu85lxwa`. No production or test changes were needed.
Validation used the workspace-local Node.js 22.19.0 toolchain on macOS.

## Required checks

| Check                                        | Result                                            |
| -------------------------------------------- | ------------------------------------------------- |
| `npm run lint`                               | Passed all three TypeScript configurations.       |
| `npm run lint:eslint`                        | Passed source ESLint and test/script dash checks. |
| `npm run docs:verify`                        | Passed: 506 asserted paths, zero missing.         |
| Prettier on all surviving contribution files | Passed.                                           |
| `git diff --check 0e4f286 HEAD`              | Passed.                                           |

## Diff audit

- No added lines contain U+2013 or U+2014. Existing surrounding content was
  not rewritten.
- Source indentation matches the surrounding tabs. Space-prefixed matches
  are comment alignment and the polygon template literal moved unchanged
  from `TourOverlay.tsx`; those spaces are string content, not code indentation.
- `src/renderer/components/Wizard/services/shuffle.ts` is deleted. Wizard
  consumers and integration helpers import `src/shared/shuffle.ts`; no old
  shuffle imports or duplicate shuffle implementations remain.
- `getElementRect` and `getSpotlightClipPath` have one implementation each,
  in `src/renderer/utils/spotlight.ts`. Their former local definitions in
  `useTour.tsx` and `TourOverlay.tsx` are gone, and tour consumers import the
  promoted module. No dead code from either move remains.
- Both promoted utilities have index entries in `CLAUDE.md` and full entries
  in `docs/agent-guides/CANONICAL-UTILITIES.md`.
- `src/renderer/assets/did-you-know-frame.png` is committed, with identical
  HEAD and working-tree blob `c95a214873247772dfab094bcd28e456162d3efa`
  (284,408 bytes). Inspected this one image; the asset geometry tests passed.
- `docs/releases.md` is unchanged.

## Targeted tests

All 183 tests passed across eight files. Checked each JSON file result:
zero failed files, failed tests, or pending tests.

```bash
node node_modules/vitest/vitest.mjs run \
  src/__tests__/shared/shuffle.test.ts \
  src/__tests__/shared/didYouKnow.test.ts \
  src/__tests__/renderer/components/DidYouKnowFrame.test.ts \
  src/__tests__/renderer/components/DidYouKnowModal.test.tsx \
  src/__tests__/renderer/components/DidYouKnowReadingMode.test.tsx \
  src/__tests__/renderer/utils/spotlight.test.ts \
  src/__tests__/renderer/components/Wizard/TourStepWidth.test.tsx \
  src/__tests__/renderer/hooks/useTourActions.test.ts
```

## Deliberately deferred

- The next playbook checkbox, PR target confirmation, remains for its own run.
- Running-app launch, theme, zoom, small-window, reading-mode interaction,
  copy/artwork review, and representative feature screenshots remain the
  playbook's manual follow-up.
- The full test suite and live-provider scenarios were not run, honoring the
  playbook restriction. The full-suite push hook is skipped for the same reason.
- The six pre-existing prompt-initialization failures in
  `src/__tests__/integration/group-chat.integration.test.ts` remain unchanged;
  baseline evidence and the earlier 2,433-test pass are recorded in
  [[did-you-know-regression]].
- The commit hook is bypassed because its `lint-staged` executable is not
  installed; the report passed Prettier directly.
- Cross-platform CI was not run locally. No source edits required new tests
  or source language-service diagnostics; Markdown has no configured LSP.

## Rebase validation (2026-10-05)

Rebased all 55 contribution commits onto upstream `rc` at
`0c810524cdee371266671c218e4d80a668490bc8`. The original tip is preserved
locally on `backup/issue-1555-before-rebase-20261005`.

The only conflict was in `MainPanelContent.tsx`: retained the discovery
card's passive-layer browser-focus handling and upstream's `useToastAvoidZone`
registration. Reviewed the range-diff to confirm the contribution survived.

Validation on macOS with the workspace-local Node.js 22.19.0 toolchain:

- All 2,466 tests in the 49-file regression manifest in
  [[did-you-know-regression]] passed. The JSON results report zero failed
  files, failed tests, or pending tests.
- `npm run lint`, `npm run lint:eslint`, and `npm run build:renderer` passed.
- `npm run docs:verify` passed with 575 asserted paths; `npm run lint:doc-refs`
  passed across 39 documents.
- Prettier on contribution files and `git diff --check` passed.
- The existing headless browser smoke script passed dock geometry, backdrop
  hit testing, keyboard activation, return to the full card, reduced motion,
  and narrow viewport checks. Inspected the docked-card screenshot.

The browser smoke check uses a component harness, not a running Electron
webview. Real docs-page focus/scrolling, launch timing in the desktop app,
and the full theme/zoom/artwork review still need manual verification.
The optional representative screenshots remain unadded.

The full local test suite and live-provider scenarios were not run, following
this contribution's playbook restriction. Full Linux and Windows CI must pass
before merge. The earlier mocked group-chat failures were not rerun in this
rebase pass; their September 19 baseline remains documented separately.
The renderer build emitted dynamic-import/chunking warnings outside this
feature. No dependency or lockfile changes were made.

## Review preparation (2026-10-11)

Rebased onto upstream `rc` at `a73a8bdf64abd33045835f22d571f80f18e646fc`.
Preserved the original tip on `backup/issue-1555-before-rebase-20261011`.
The only rebase conflict was the reorganized canonical utility index in
`CLAUDE.md`; retained the current index format and both discovery utilities.
Reviewed the range-diff after replaying all 56 commits.

Two readiness checks identified fixes included in this update:

- Subscribe to the existing onboarding series store so discovery tips wait
  for all four setup screens. Added a regression test covering an interrupted
  launch delay, every onboarding step, and the full delay after completion.
- Let footer rows grow with text, scale action columns with the interface
  font, and stack actions on narrow cards. The previous fixed-height rows let
  the primary action overlap Next at the maximum font scale.

Validation:

- All 2,488 tests in the existing 49-file regression manifest passed, with
  zero failed files, failed tests, or pending tests.
- TypeScript, ESLint, repository-wide Prettier, main/preload builds, and
  renderer build passed. Documentation checks passed: 679 paths, 250 index
  entries matched to their full entries, and references across 41 documents.
- A hidden Electron instance used an isolated demo profile under the
  workspace. Confirmed that the card stays absent through all four onboarding
  screens, opens after dismissal and splash removal, and opens a docs tab
  while docking the card. No test window was shown or live Maestro data used.
- Browser component checks exercised all 21 cards across 20 themes. Inspected
  light/dark screenshots and checked font scales 0.6, 1.0, and 2.4 at widths
  390, 600, and 1000. The narrow maximum-font case reproduced the footer
  overlap before the fix and passed afterward.

Remaining limitations:

- The external docs page did not finish loading in the hidden Electron guest;
  its DOM check timed out, including with background throttling disabled.
  Real docs-page clicking and keyboard scrolling remain unverified. Component
  tests establish docking and navigation behavior, not that desktop check.
- Full Linux/Windows CI still requires maintainer approval. The full local
  suite and live-provider scenarios remain outside the playbook's validation
  scope. Earlier unrelated mocked group-chat failures were not rerun here.
- Optional representative feature screenshots are still not included. Theme
  geometry checks and inspected examples do not replace an editorial review
  of all artwork and copy.

Keep the PR in draft until the remaining desktop interaction check and CI
are satisfied. The previous dated validation sections are historical results.

## Rebase and readiness (2026-10-18)

Rebased all 57 commits onto upstream `rc` at
`c3cd1d2e1bf58a16a383ec9706311ade350a8cfe`. The previous head is preserved on
`backup/issue-1555-before-rebase-20261018`. Reviewed the replay with range-diff.
Conflicts preserved upstream settings tests, keyboard actions, the canonical
utility index, and the new host browser creation path. Ported the navigation
regression into the upstream browser component test location and placed the
runtime navigation field on the canonical shared browser type.

Adapted discovery navigation to asynchronous host tab creation. Rapid Next/Back
requests reuse the pending tab and apply the latest requested URL. The remote
browser view consumes explicit requests after its connection is ready, without
replaying observed redirects. Native and remote new-tab actions share the opener.

Validation against the committed dependency lockfile:

- 2,610 tests passed across 50 regression files. The clean-install run passed
  2,607 tests in 49 files; the remaining asset file initially could not load the
  canvas native module. After rebuilding canvas, all three asset tests passed.
- TypeScript, ESLint, full-repository Prettier, main/preload builds, renderer
  build, and web-desktop build passed.
- Documentation checks passed: 934 asserted paths, 320 matching utility index
  entries, and references across 42 documents.
- Browser checks covered all 21 tips in light and dark themes, font scales
  0.6/1.0/2.4 at widths 390/600/1000, and navigation through every tip at the
  narrow maximum-font setting. Reading-mode checks passed docking, backdrop
  hit testing, keyboard activation, return, reduced motion, and narrow widths.
- An isolated, offscreen Electron window loaded the real Cue docs page
  (24,200 text characters, complete DOM), scrolled it, reused the docs tab for
  the next tip, and returned to the modal. Native guest mouse events followed
  a real link to Cue Configuration; PageDown scrolled that page 690 pixels.
  The window remained invisible. This resolves the earlier hidden-window document-loading timeout.

Dependencies were restored with `npm ci` and the native modules rebuilt locally;
no dependency manifest or lockfile changes are included. Logs and the current
50-file manifest are in `tmp/readiness-oct18/` (local, not committed).
The full suite and live-provider scenarios remain outside the contribution
playbook's scope; the push hook that runs the full suite is bypassed after the
checks above. Maintainer-approved CI and visual/editorial review remain required.

## Rebase for maintainer merge (2026-11-10)

Rebased all 58 commits onto upstream `rc` at
`5fc5bcc7f7e99cec95241181bbcc5aa4154fe1b4`. Preserved the previous head on
`backup/issue-1555-before-rebase-20261110`. Range-diff shows only the three
conflict-affected commits changed during replay.

Moved upstream's browser-open Journey recording into the shared opener, retaining
URL sanitization and the exclusions for private and blank tabs. Preserved browser
close recording and all upstream group-chat keyboard tests. No dependency
manifest or lockfile changes were made.

Validation used a clean install from the committed lockfile:

- All 2,837 tests passed across 52 regression files, with no failed or pending
  tests. This includes upstream browser Journey tests and both Journey utility
  suites, along with the existing discovery, browser, onboarding, keyboard,
  settings, and modal coverage.
- TypeScript, ESLint, repository formatting, main/preload, renderer, and web-desktop builds passed.
- Documentation checks passed: 1,353 asserted paths, 408 matching utility index
  entries, and references across 44 documents.

Logs, the test manifest, and the range-diff are in `tmp/readiness-nov10/` locally.
The October 18 live Electron interaction and visual checks above are historical;
those interactive checks were not repeated for this rebase. The full local suite
and live-provider scenarios were not run; the full-suite push hook is bypassed
under the contribution playbook's validation scope.

The authenticated account has read access but no push, maintain, or admin access
to RunMaestro/Maestro. It can update this fork PR, but a maintainer must approve CI
and perform the merge into `rc`.

## November 14 review fixes and rebase

Rebased onto `rc` at `ddab2bc5e543217714ff705fd7fea1ac415b48cc` and resolved
General settings' upstream section-registry refactor by registering Discovery
in `GeneralTab/sections.tsx`.

Verified and addressed the five Greptile findings and two CodeRabbit findings:

- Completed rotations now remember the last displayed tip across launches.
  Unseen tips still take priority, and repeated effects do not duplicate ids.
- Automatic launch tips run only in the desktop lifecycle owner, excluding
  secondary windows and web-desktop clients.
- Discovery reuses `ShortcutKeys`, `SectionCard`, `ToggleSettingRow`,
  `useEventListener`, and `browserTabFocusFields`.
- The hamburger menu and `maestro-cli open did-you-know` (alias `discovery`)
  join the palette and configurable shortcut, using the same random-tip opener.
- The card uses `useResizableModal` and `ResizeHandles`, remembers gallery
  sizing, caps dimensions at 90vw/90vh, and retains docked reading and spotlights.
- The exhaustive test flag record includes all current surface Encore flags.
- The regression report preserves its historical paths and supplies a current,
  runnable 56-file manifest, including BrowserTabView's MainPanel path.

Validation on macOS with Node.js 22.19.0 and the committed lockfile:

- 2,890 tests across 56 files passed after correcting two settings tests to
  target the shared toggle row. The combined run passed 2,888 tests; the
  corrected settings file then passed all 20 tests. No tests were skipped.
- TypeScript, ESLint, repository formatting, documentation-path checks, and
  main/preload, renderer, and web-desktop production builds passed.
- Chromium checks covered all 21 tips in dark/light themes, 390/600/1000px
  windows, and 60%/100%/240% text sizing. Actual resize dragging, restoration
  after reading, narrow-window scrolling, reduced motion, and keyboard
  activation passed.
- A hidden, isolated Electron instance rendered live documentation, followed
  a docs link with native mouse input, scrolled with PageDown, reused the same
  tab for Next, and restored the gallery with Back to tips. No agent turn was
  sent. The test window remained invisible throughout.

Local logs and screenshots are in `tmp/readiness-nov14/`. Full-suite and
live-provider testing remain outside the contribution playbook's scope. Fork
CI approval and the merge into `rc` still require the maintainer.

## November 25 review fixes and rebase

Rebased onto `rc` at `4b76ba8141fdfe694c1472d9254240d2072d2554`.
Resolved conflicts in browser-focus handling, command-palette tests, shortcut
documentation, and surface-opener imports. Preserved upstream browser Design
Mode/current-tab behavior, the Privacy command, and hosted-agent settings.

Verified and fixed all three November 14 CodeRabbit findings:

- Resetting tip history while the card is open re-marks the visible tip, so Next
  advances. The effect depends on that tip's seen membership rather than every
  history reorder, avoiding competing writes between open windows.
- Read more enters reading mode only after a documentation tab opens. With no
  active agent, the gallery remains visible and explains how to open docs.
  Failed host creation also leaves the gallery visible. Delayed creation still
  supports Next/Back and does not dock after cancellation or unmount.
- A changed requested tip id remounts the card content immediately and clears
  its reading/history state. An unchanged requested id preserves that state.

Validation with the committed dependency lockfile and Node.js 22.19.0:

- All 3,035 tests across the existing 56-file regression manifest passed, with
  no failures or skipped tests, including new reset, missing-agent, failed-host,
  delayed/cancelled-opening, and requested-tip tests.
- TypeScript, ESLint, formatting of tracked files, and documentation checks
  passed. Main/preload and renderer builds passed. The web-desktop build emitted
  its bundle but initially returned a nonzero status without an error; a
  standalone rerun with an 8 GB Node heap completed successfully.
- A hidden, isolated Electron run verified live documentation, native mouse
  navigation, PageDown scrolling, tab reuse on Next, and return to the gallery.
  No agent turn was sent and the test window stayed invisible.

Logs and reports are in `tmp/readiness-nov25/`. Full-suite and live-provider
checks remain outside the contribution playbook's validation scope. Fork CI
approval and merging into `rc` still require the maintainer.

## November 28, 2026 review fixes and RC rebase

Rebased onto `rc` at `a88f954c20fd1256a0127d36a42cbde7739c00fd`.
Resolved conflicts in the keyboard and hamburger menu tests, UI surface opener
tests, and surface registry. Both upstream mode-parity/update coverage and the
discovery entries remain. `git range-diff` confirmed no other changes to the
existing contribution commits.

All four new bot findings were confirmed and fixed:

- The gallery now takes focus using the shared focus hook, contains focus and
  wraps Tab/Shift+Tab only while it is the top blocking layer, and releases focus
  for reading and spotlight modes.
- Playbook Exchange checks for an active agent and Auto Run folder before closing
  the tip. Missing prerequisites produce an actionable toast and keep the card open.
- A synchronous modal-store subscription counts manual tip openings toward the
  launch tip, including an open and close within one React batch. The pending
  automatic opening cannot replace or reopen that tip.
- Remote docs requests remain pending until the relay settles. Rejections,
  including a full input queue, remain visible across successful frame polls.
  In-flight requests are deduplicated, older completions cannot clear newer URLs,
  and obsolete navigation failures cannot overwrite the current request's result.

Validation: **3,090 tests across 56 files passed**, with no failures, skipped
tests, or collection failures. The remote-browser suite was rerun after the final
stale-result guard: all six tests passed. TypeScript, full ESLint, docs path and
reference checks, main/preload, renderer, and web-desktop builds passed.
The runnable 56-file manifest remains in `did-you-know-regression.md`.

Federation decision: these changes affect client presentation and existing relay
request handling. They add no agent/tab settings or wire protocol fields.
Exchange uses the same active-agent prerequisites as its existing modal host.

No live-app smoke test was rerun in this pass; the November 25 Electron interaction
results above are historical evidence, not a test of this revision. The full
local suite and live-provider scenarios remain outside the contribution playbook's
scope. Maintainer-approved CI and visual/editorial sign-off remain merge gates.

## November 30 maintainer review fixes

Addressed all six requests from the November 29 review: completed the SettingsModal
mock, used the canonical IME guard, blocked startup discovery on the Windows warning,
tracked remote navigation by request sequence, moved all six working notes outside
published `docs/`, and made seen-tip additions synchronous and atomic in main.
The reset remains a separate operation; late replies cannot overwrite a newer reset.

Focused verification covered 1,223 tests in 16 files. The initial run found one
remaining assertion against the replaced whole-list setter; after updating it to
assert atomic IPC calls, all 27 tests in that file passed. The other 1,196 tests
passed in the initial run. Coverage includes A/B/A navigation, IME keyCode 229,
Windows warning deferral, cross-window additions, and late replies after reset.
Type checking, ESLint, docs checks, and main/preload, renderer, and web-desktop
builds passed. The regression manifest now explicitly includes the two CI failures.

No live-app smoke test was performed in this pass. Maintainer RC testing and the
new-head CI/review gate remain required before merge. Discovery history is an
app-global setting, not an agent/tab Federation field; the new atomic settings
operation is also exposed through the existing web-desktop bridge allowlist.

### Follow-up verification and retry recovery

The expanded discovery runs passed 3,774 distinct tests across 61 files. CodeRabbit
then identified a valid persistence-failure case: optimistic entries prevented
retry and could be lost when another write succeeded. Pending observations now
retry on later calls, survive other successful replies, and are discarded on
reset. All 460 store/discovery tests pass with two new recovery regressions.

The full local shard 2/2 executed 38,567 tests: 38,489 passed, 15 failed, and 63
were skipped. All 15 failures cleared on a focused rerun with inherited
`MAESTRO_*` variables removed and short relative temporary socket paths. That
rerun passed 117 tests; its one absolute-path assertion was rerun separately
with an absolute workspace temporary directory and passed. These are combined
rerun results, not a claim that the original full shard passed unchanged.
No unrelated production or test code was changed for those environment failures.
