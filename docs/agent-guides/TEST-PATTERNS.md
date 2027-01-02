<!-- Verified 2026-12-08 against chore/test-suite-cleanup -->

# Test Patterns

Test strategy, Vitest project layout, speed guidelines, mock setup, and reusable patterns for the Maestro codebase.

---

## Test Value and Scope (What Earns a Test)

Maestro optimizes for **high-signal behavioral tests and fast CI (especially on Windows)**, not line-coverage quotas. Every test file carries real startup, transform, and maintenance cost. Before creating a new test file, decide whether the behavior actually warrants one and pick the lightest layer that proves it.

### Write Tests For

- **Behavioral contracts and state transitions:** store actions, reducers, queues, tab/session lifecycle, routing, scheduling, and pure transformation/parsing logic.
- **Boundaries and persistence:** IPC handlers, preload security boundaries, CLI commands, SQLite/JSON persistence, crash/restart recovery, migrations, and cross-process wire formats.
- **Security, trust, and safety invariants:** path containment, command escaping, SSH remote resolution, plugin capability/consent gates, isolated `<webview>` hardening, and destructive-action confirmations.
- **Real regressions:** targeted regression tests for bugs that actually happened (including DOM/focus/keyboard/IME interactions when the bug lives in the UI layer).

### Skip Low-Value, High-Overhead Tests

| Instead of writing...                                                                                                              | Do this instead                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Renders with default props / displays title / hides when `isOpen={false}`" component tests                                        | Extract logic into a pure helper, service, or store action and test that in `node-renderer`; use `jsdom` only for real interaction, focus, or safety flows |
| CSS class, inline-style, theme-token, static copy, or layout-wrapper assertions                                                    | Let visual review and TypeScript cover static presentation; assert behavioral state (for example, persisted zoom scale or selected mode)                   |
| Constant-snapshot or TypeScript type-shape tests                                                                                   | Let `npm run lint` (`tsc`) enforce types and static structure                                                                                              |
| Mock-mirroring pass-through tests (mocking `ipcRenderer.invoke` or a hook just to assert a 3-line wrapper forwarded the same args) | Test the real handler, bridge contract, or non-trivial transformation at the boundary                                                                      |
| Duplicated per-component suites on trivial `ui/` primitives or decorative widgets                                                  | Cover shared behavior once where the contract lives                                                                                                        |

---

## Test Configuration

### Vitest Setup (Three Projects)

Config files: `vitest.config.mts` and `vitest.node-renderer.mts`.

| Project         | Environment | Pool      | Setup Files                                                                   | What Runs Here                                                                                  |
| --------------- | ----------- | --------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `node`          | `node`      | `forks`   | `src/__tests__/setup-folder-trust.ts`                                         | `main/`, `cli/`, `shared/`, `maestro-p/`, `web-server/` - everything outside renderer/web       |
| `node-renderer` | `node`      | `threads` | `src/__tests__/setup-node-renderer.ts`, `src/__tests__/setup-folder-trust.ts` | Default for renderer/web `.test.ts` suites (pure utils, stores, `window.maestro`-only services) |
| `jsdom`         | `jsdom`     | `forks`   | `src/__tests__/setup.ts`, `src/__tests__/setup-folder-trust.ts`               | All `.test.tsx` suites plus the opt-out list `rendererJsdomTs` in `vitest.node-renderer.mts`    |

Key notes:

- **Default to `node` or `node-renderer`.** Booting `jsdom` costs ~2.4s per test file on Windows CI (vs ~0ms in `node`/`node-renderer`). Renderer/web `.test.ts` files run in `node-renderer` automatically; only add a `.test.ts` path to `rendererJsdomTs` in `vitest.node-renderer.mts` if it genuinely needs a browser DOM (`renderHook`, `document.*`) or mutates `process.env`.
- **Thread safety in `node-renderer`:** `node-renderer` runs under `pool: 'threads'` (faster module transform/import), so suites running there must not mutate process-global state like `process.env` or `process.platform` or load native addons. Opt files that mutate `process.env` into `rendererJsdomTs` (`forks`).
- **Keep `isolate: true`:** Vitest file isolation stays enabled across all projects so Zustand stores and `vi.mock` registries cannot leak across suites.
- **Worker cap:** `vitest.config.mts` dynamically caps workers (`4` on CI, up to `6` locally on Windows, up to `8` on macOS/Linux; override with `VITEST_MAX_WORKERS`).
- **Excluded from default run:** `src/__tests__/integration/**`, `src/__tests__/e2e/**`, `src/__tests__/performance/**`.

Coverage uses `v8` provider with `text`, `text-summary`, `json`, and `html` reporters.

### Keeping Tests Fast (Especially on Windows and CI)

1. **Avoid barrel imports in tests.** Import directly from the defining module (for example, `../../../renderer/hooks/tabs/useTabHandlers`) instead of barrel re-exports like `../../../renderer/hooks`. Barrel imports pull dozens of unrelated modules into Vitest's per-file transform/import graph.
2. **Eliminate real wall-clock waits.** Use `vi.useFakeTimers()` and `await vi.advanceTimersByTimeAsync(...)` for timeouts, debounces, and periodic timers. When mocking async processes or commands, emit exit/completion callbacks explicitly instead of letting fallback timeouts expire.
3. **Use `{ interval: 5 }` on `vi.waitFor` for in-memory state.** Vitest's default 50ms polling interval rounds up to ~103ms per tick on Windows; a suite with 15-50 `vi.waitFor` calls wastes seconds sleeping on already-resolved microtasks.
4. **Use `os.tmpdir()` for scratch directories.** Do not create temporary fixtures under `.maestro/` in the repository tree (which triggers workspace watchers and Windows antivirus scans). Always clean up in `afterEach` / `afterAll`.
5. **Avoid unnecessary NTFS flushes and oversized fixtures in loops.**
   - For SQLite tests, use `nodeSqliteBetterSqlite3Mock()` from `src/__tests__/helpers/nodeSqlite.ts` (which applies `PRAGMA synchronous = OFF` in tests while keeping handle cleanup safe on corrupt-file paths).
   - For disk-heavy filesystem loops (hundreds of writes in one test), stub `fsyncSync: vi.fn()` in the test's `fs` mock while keeping dedicated `vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(...)` tests for fsync-failure semantics.
   - For retention/count tests that create 30-50 records per test, keep the per-record payload compact rather than repeating megabyte strings across every record; test large-payload bounds in a single dedicated test.
   - **Never weaken durability in production code** (`src/main/`, `src/shared/`) to make tests faster.

### Running Tests

```bash
npm run test                            # Unit tests (excludes integration/e2e/performance)
npm run test:watch                      # Watch mode
npx vitest run path/to/file.test.ts     # Single file
npx vitest run --project node-renderer  # Pure-logic renderer suites only
npx vitest run --project jsdom          # React/DOM suites only
```

For parameterized tests that need `TestContext` (for example, runtime `skip()` when a prerequisite is unavailable), use `it.for(cases)(name, (row, context) => ...)`. `it.each` supplies row arguments, not a separate test-context argument.

Guard a test that needs a real file symlink with `it.skipIf(!canCreateFileSymlink)` from `src/__tests__/helpers/symlink.ts` (Windows can refuse them; it never skips when `CI` is set), and create directory links as `'junction'` so they run everywhere.

For real POSIX-shell fixtures under Git for Windows, translate Git drive paths relative to the native fixture root and join them to the shell's `pwd -P` root. Do not assume `/c/...`: temporary directories can appear under `/tmp`.

For spawn-parity checks, freeze only `Date` across compared launches; generated temp-file timestamps are not stable across real-clock calls. Compare observable spawn payloads, not incidental filename formats.

### maestro-p Live Suite

The maestro-p unit tests (`src/__tests__/maestro-p/`) mock the PTY. The behavior that breaks in the field (envelopes, exit codes, slash commands, trust dialogs, `--continue`, process cleanup) only shows against a real `claude` TUI, so `scripts/maestro-p-suite.mjs` runs the binary end to end. Each case runs a real turn on the account it runs as. Run it after any change to `src/maestro-p/`, and add a case when you fix a bug only a live run can see.

```bash
npm run test:maestro-p:live -- --local                          # build this checkout and test it
npm run test:maestro-p:live -- --local --only T18,T20           # a subset
npm run test:maestro-p:live -- --config-dir ~/.claude-work      # another account
npm run test:maestro-p:live -- --cli <Resources>/maestro-cli.js --cli-agent <id>   # adds T22, the CLI send path
```

Test folders go under `.maestro/scratch/maestro-p-suite` (override with `--root`), which must sit inside a folder claude already trusts on that account. Exit code: `0` all pass, `2` only known-issue failures (`KNOWN` in the script), `1` anything unexpected. Raw stdout and stderr of every failing run are kept under `<root>/logs/`.

---

## File Organization

```text
src/
├── __tests__/
│   ├── setup.ts                          # Global test setup
│   ├── cli/
│   │   ├── commands/                     # CLI command tests
│   │   │   ├── list-agents.test.ts
│   │   │   ├── list-groups.test.ts
│   │   │   ├── list-playbooks.test.ts
│   │   │   ├── list-sessions.test.ts
│   │   │   ├── run-playbook.test.ts
│   │   │   ├── send.test.ts
│   │   │   ├── show-agent.test.ts
│   │   │   └── show-playbook.test.ts
│   │   ├── output/                       # CLI output formatter tests
│   │   │   ├── formatter.test.ts
│   │   │   └── jsonl.test.ts
│   │   └── services/                     # CLI service tests
│   │       ├── agent-sessions.test.ts
│   │       ├── agent-spawner.test.ts
│   │       ├── batch-processor.test.ts
│   │       ├── playbooks.test.ts
│   │       └── storage.test.ts
│   ├── renderer/
│   │   ├── components/                   # Component tests (*.test.tsx)
│   │   │   ├── ui/                       # Shared UI component tests
│   │   │   ├── shared/                   # Shared component tests
│   │   │   ├── DirectorNotes/
│   │   │   ├── DocumentGraph/
│   │   │   ├── History/
│   │   │   ├── InlineWizard/
│   │   │   ├── SessionList/
│   │   │   ├── Settings/
│   │   │   ├── UsageDashboard/
│   │   │   ├── Wizard/
│   │   │   └── *.test.tsx                # Individual component tests
│   │   ├── hooks/                        # Hook tests
│   │   │   ├── batch/
│   │   │   ├── keyboard/
│   │   │   ├── symphony/
│   │   │   └── *.test.ts
│   │   ├── stores/                       # Zustand store tests
│   │   │   └── *.test.ts
│   │   ├── contexts/                     # Context tests
│   │   ├── services/                     # Service tests
│   │   ├── types/                        # Type tests
│   │   └── utils/                        # Utility tests
│   ├── main/
│   │   ├── agents/                       # Agent definition/capability tests
│   │   ├── ipc/                          # IPC handler tests
│   │   ├── parsers/                      # Output parser tests
│   │   └── storage/                      # Storage tests
│   ├── shared/                           # Shared utility tests
│   ├── integration/                      # Integration tests (excluded from default run)
│   ├── e2e/                              # End-to-end tests (excluded from default run)
│   └── performance/                      # Performance tests (excluded from default run)
├── main/
│   ├── process-listeners/__tests__/      # Co-located listener tests
│   ├── process-manager/utils/__tests__/  # Co-located utility tests
│   └── runtime/__tests__/               # Co-located runtime tests
└── renderer/
    └── utils/__tests__/                  # Co-located renderer utility tests
```

### Co-located vs Centralized Tests

Most tests live under `src/__tests__/` mirroring the source structure. Some unit tests are co-located in `__tests__/` directories next to their source files (mainly in `src/main/`). Both patterns are valid. The centralized `src/__tests__/` directory is preferred for new tests.

---

## Global Test Setup

All three Vitest projects load `src/__tests__/setup-folder-trust.ts` (redirects provider folder-trust writes out of the real home directory). The two renderer projects also share a single `window.maestro` factory (`src/__tests__/setup-maestro-mock.ts`):

- **`src/__tests__/setup-node-renderer.ts`** (`node-renderer` project): lightweight Node setup with `window.maestro`, in-memory `localStorage`/`sessionStorage`, `EventTarget`-backed `window` events (all reset in `afterEach`), dynamic timer/`requestAnimationFrame` delegation to `globalThis` (so `vi.useFakeTimers()` intercepts `window.setTimeout` / `setInterval`), `shortcutFormatter`, and `@sentry/electron/renderer` mocks. No jsdom, no React, no Testing Library.
- **`src/__tests__/setup.ts`** (`jsdom` project): extends the shared `createMockMaestro()` with `@testing-library/jest-dom`, `lucide-react` Proxy icon mocks, `ResizeObserver`/`IntersectionObserver`, and DOM element stubs.

When you add a new `window.maestro.*` namespace or method to the global mock, add it once in `src/__tests__/setup-maestro-mock.ts` so both projects stay in sync.

### 1. Lucide React Icons (Proxy Mock)

All icon imports from `lucide-react` are auto-mocked via a `Proxy`:

```typescript
vi.mock('lucide-react', () => {
	return new Proxy(
		{},
		{
			get(_target, prop: string) {
				// Returns a mock SVG component with a data-testid
				return createMockIcon(prop);
			},
		}
	);
});
```

This means any `import { SomeIcon } from 'lucide-react'` works without listing every icon.

### 2. Shortcut Formatter

Mocked to always use non-Mac format (`Ctrl+` instead of platform-dependent output):

```typescript
vi.mock('../renderer/utils/shortcutFormatter', () => ({
	formatKey: vi.fn((key) => SHORTCUT_KEY_MAP[key] || key.toUpperCase()),
	formatShortcutKeys: vi.fn((keys, sep = '+') => keys.map(formatKey).join(sep)),
	formatMetaKey: vi.fn(() => 'Ctrl'),
	formatMetaKeyName: vi.fn(() => 'Ctrl'),
	isMacOS: vi.fn(() => false),
}));
```

A `vi.mock` factory **replaces the whole module**, so any export the component
imports but the factory omits comes back `undefined` and the render dies with
`X is not a function`. When you add an export to `shortcutFormatter.ts`, add it
to `src/__tests__/setup.ts` and to every per-file override that re-mocks the
module.

### 3. Browser APIs

```typescript
// matchMedia
window.matchMedia = vi.fn().mockImplementation((query) => ({
	matches: false, media: query, addEventListener: vi.fn(), ...
}));

// ResizeObserver - simulates 1000x500px layout
global.ResizeObserver = MockResizeObserver;

// IntersectionObserver
global.IntersectionObserver = vi.fn().mockImplementation(() => ({
	observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn(),
}));

// Scroll methods
Element.prototype.scrollTo = vi.fn();
Element.prototype.scrollIntoView = vi.fn();

// offsetWidth (returns 1000 for responsive breakpoints)
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
	configurable: true,
	get() { return 1000; },
});
```

### 4. `window.maestro` Mock (IPC Bridge)

The complete Electron IPC bridge is mocked globally. This is the most important mock - it covers all `window.maestro.*` namespaces:

```typescript
const mockMaestro = {
	settings: {
		get: vi.fn().mockResolvedValue(undefined),
		set: vi.fn().mockResolvedValue(undefined),
		getAll: vi.fn().mockResolvedValue({}),
	},
	sessions: {
		get: vi.fn().mockResolvedValue([]),
		save: vi.fn().mockResolvedValue(undefined),
		setAll: vi.fn().mockResolvedValue(undefined),
	},
	process: {
		spawn: vi.fn().mockResolvedValue({ pid: 12345 }),
		write: vi.fn().mockResolvedValue(undefined),
		kill: vi.fn().mockResolvedValue(undefined),
		onOutput: vi.fn().mockReturnValue(() => {}),
		onExit: vi.fn().mockReturnValue(() => {}),
	},
	git: { /* branch, status, diff, isRepo, worktreeSetup, createPR, ... */ },
	fs: { readDir, readFile, stat, directorySize, homeDir },
	agents: { detect, getConfig, setConfig, getCapabilities, ... },
	autorun: { readDoc, writeDoc, watchFolder, readFolder, listDocs },
	playbooks: { list, create, update, delete, export, import },
	notification: { speak, show, onCommandCompleted },
	dialog: { selectFolder, saveFile },
	shell: { openExternal, openPath, trashItem },
	stats: { recordQuery, getAggregation, ... },
	// ... many more namespaces
	platform: 'darwin',  // synchronous string
};

window.maestro = mockMaestro;
```

Individual tests can override specific methods:

```typescript
vi.mocked(window.maestro.settings.get).mockResolvedValue('custom-value');
```

---

## Cross-Platform Path Assertions

Tests run on the CI matrix (Linux + Windows), so any assertion about a filesystem path must be OS-agnostic. Production code emits native paths via `path.join`, `path.resolve`, and `os.homedir()`, which differ per platform (`/a/b` vs `C:\a\b`), and `os.homedir()` is not `process.env.HOME` on Windows.

```typescript
// WRONG - POSIX-only; passes on the Linux leg, fails on the Windows leg
expect(outputPath.startsWith('/')).toBe(true);
expect(outputPath.endsWith('/sub/out.zip')).toBe(true);
expect(outputPath).toBe(`${process.env.HOME}/Desktop/p.zip`);
expect(key).toBe('/home/u/.claude');

// CORRECT - assert the behavior through the path/os API
import path from 'path';
import os from 'os';
expect(path.isAbsolute(outputPath)).toBe(true);
expect(outputPath.endsWith(path.join('sub', 'out.zip'))).toBe(true);
expect(outputPath).toBe(path.join(os.homedir(), 'Desktop', 'p.zip'));
const configDir = path.join(os.tmpdir(), '.claude-test'); // native absolute fixture
const key = resolveConfigDirKeyFromEnv({ CLAUDE_CONFIG_DIR: configDir });
expect(key).toBe(path.resolve(configDir));
```

Never hardcode `/`, `\`, or `process.env.HOME` in path assertions or path fixtures. Use `path.isAbsolute`, `path.join`, `path.resolve`, `os.homedir()`, and `os.tmpdir()` so the test verifies identical behavior on every OS.

### Reading Source or Docs as Text (`readTextLf`)

The Windows leg checks the tree out with CRLF line endings. A test that reads a repository file and looks at its line structure (`indexOf('\n\t}')`, a regex with `\n` in it, a `split('\n')` count, a line-length limit) finds nothing there, or one extra character per line, and fails only on Windows. Read the file through the shared helper instead of a bare `readFileSync(file, 'utf8')`:

```typescript
import { readTextLf, toLf } from '../helpers/sourceText';

const source = readTextLf(path.join(SRC, 'renderer/components/MainPanel/MainPanel.tsx'));
```

`toLf(text)` normalizes text you already hold. A script that CI runs over the docs (`scripts/*.mjs`) cannot import a test helper, so it splits on `/\r?\n/` itself (see `entryLines()` in `scripts/verify-docs-paths.mjs`).

---

## Common Mock Patterns

### Mocking Zustand Stores

Zustand stores are singletons. Prefer seeding the **real** store with `setState` after a full reset. Do not hand-roll partial default snapshots that drift from each store's create-time initial state.

**Approach 1: `resetAllStores()` then seed (preferred)**

```typescript
import { resetAllStores } from '../../helpers';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';

beforeEach(() => {
	resetAllStores();
	// Optional: seed only what this test needs
	useSessionStore.setState({ sessions: [createMockSession()], activeSessionId: 's1' });
	useSettingsStore.setState({ activeThemeId: 'dracula' });
});
```

`resetAllStores()` / `resetStore()` / `resetStores(...)` live in `src/__tests__/helpers/resetStores.ts` (re-exported from `src/__tests__/helpers`). They use Zustand v5 `getInitialState()` with replace mode and deep-clone `Set`/`Map`/array/plain-object defaults so in-place mutations cannot poison later tests. Store actions keep their original function references.

For a single-store unit suite, `resetStore(useSessionStore)` (or `resetStores(useSessionStore, useUIStore)`) is enough.

**Approach 2: vi.mock with selector function (legacy; avoid for new tests)**

```typescript
const mockSettingsState: Record<string, unknown> = {
	settingsLoaded: false,
	activeThemeId: 'dracula',
	setActiveThemeId: vi.fn(),
};

vi.mock('../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: Object.assign(
		(selector: (s: Record<string, unknown>) => unknown) => selector(mockSettingsState),
		{
			getState: () => mockSettingsState,
			setState: vi.fn(),
			subscribe: vi.fn(() => vi.fn()),
		}
	),
}));
```

### Mocking CLI Services

CLI tests mock storage and spawner services:

```typescript
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn(),
	getSessionById: vi.fn(),
	readSessions: vi.fn(),
}));

vi.mock('../../../cli/services/agent-spawner', () => ({
	spawnAgent: vi.fn(),
	detectAgent: vi.fn(),
}));
```

### Isolating a Test From the Developer's Shell (`isolateAgentEnv`)

Agent env defaults are **shell-wins by design** on the CLI: the `cli` surface
of `buildAgentEnvironment()` (`src/shared/maestro-lib/launch/env.ts`) layers an
agent's `defaultEnvVars` / `batchModeEnvVars` UNDER `process.env`, so a user who
exported a value keeps it.
That means any assertion about a DEFAULT value is really an assertion about
whatever the test runner's shell happened to export, and it fails on that
machine only.

This has already bitten once: Claude Code exports
`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=0` into the shells it runs, so the two
`agent-spawner.test.ts` tests asserting the `'1'` default failed for anyone
running the suite from a Maestro terminal or an agent shell, passed in CI, and
blocked the pre-push hook on a phantom failure.

Call `isolateAgentEnv()` in the body of any `describe` that asserts a default
env value. It registers its own `beforeEach` / `afterEach`, so it belongs at
collection time, not inside another hook:

```typescript
import { isolateAgentEnv } from '../../helpers/agentEnvIsolation';

describe('spawnAgent', () => {
	isolateAgentEnv();
	// ...
});
```

A test that deliberately exercises the shell-wins path just sets the variable in
its own body - that runs after the `beforeEach`, and the `afterEach` restores
the real value, so no `try`/`finally` dance is needed. Do NOT hand-roll another
save / delete / restore block; there were three near-identical copies in one
file and only some of them were applied where they mattered. When an agent
definition gains a new `defaultEnvVars` key, add it to
`SHELL_OVERRIDABLE_AGENT_ENV_KEYS`.

### Driving the Real Claude Code CLI (`claudeTurn`)

An opt-in suite that needs a real Claude Code turn uses `claudeTurn()` in
`src/__tests__/helpers/claudeTurn.ts`: it starts the CLI with a clean environment, reads its
`stream-json` output, and throws a `ClaudeTurnError` that still holds what the turn did. For an agent
the token proxy compresses, `bindRetrievalLaunch()` and `startBridgeHost()` in
`src/__tests__/helpers/retrievalLaunch.ts` give the launch its retrieve tool as a spawn does. Point the
CLI at the proxy's `/agent/<id>/` URL (`tokenProxyLaunchGatewayUrl()`), and put a `recordingRelay`
behind the proxy to read what the provider counted.

The token savings trial (`token-savings-trial-e2e.test.ts`, `MAESTRO_TOKEN_TRIAL=1`) is built on these.
Its header lists the settings. A new trial task goes in `src/__tests__/fixtures/token-trial/tasks.ts`, with a reference solution and a plausible mistake: `token-trial-tasks.test.ts` proves its check with both, without a provider. The rules for a final run are in `docs/research/token-savings-trial-protocol.md`, and `scripts/analyze-token-trial.mjs <results.jsonl>` applies them.

### Starting the Model Server in an On-Device Suite (`scratchKeySeal`)

The opt-in local-model suites (`*-e2e.test.ts` under `src/__tests__/main/local-models/`) share
ONE scratch data dir, `$TMPDIR/maestro-local-model-e2e`, so a model is downloaded once. The Maestro
model server keeps its sealed API key in that dir between runs. The real seal is Electron's
`safeStorage`, which works only inside the app, so a suite gives the server a stand-in:

```typescript
import { scratchKeySeal } from '../../helpers/scratchKeySeal';

configureModelServer({
	dataDir: () => DATA_DIR,
	osSeal: () => scratchKeySeal(),
	safeSend: () => {},
});
```

Every suite MUST use this one. A suite with a seal of its own cannot open the key the last suite
wrote, and the server refuses to start with `key-unavailable`. That happened to the routing eval
on 2026-10-12, when five suites each carried their own copy of the same literal. Pass
`scratchKeySeal(() => available)` to take the key store away mid-test, as `model-server-e2e` does.

### Driving a Touch-Only Branch (`setCoarsePointer`)

`isCoarsePointer()` (`src/renderer/utils/touch.ts`) reads
`window.matchMedia('(pointer: coarse)')`. jsdom has no `matchMedia`, so every
test sees a mouse by default and a touch-only branch - the mic button, tap-to-
open on a table row, tap-again-to-apply in the model console - is never
exercised. Use the shared stub rather than defining `matchMedia` inline:

```typescript
import { restorePointer, setCoarsePointer } from '../../helpers/mockPointer';

afterEach(() => restorePointer());

it('opens the row on a single tap under a coarse pointer', () => {
	setCoarsePointer(true);
	// ...render and fireEvent.click(...)
});
```

`setCoarsePointer(true)` answers `matches: true` ONLY for a query containing
`pointer: coarse`, so a component that also asks `(prefers-reduced-motion)` or
`(max-width: ...)` keeps seeing `false` there. `restorePointer()` puts back
whatever `matchMedia` was before the first call (or deletes it, matching bare
jsdom), so the stub cannot leak into the next file. Pair every `true` with a
`false` case: the point of the coarse branch is that the MOUSE path is
unchanged, and only a second test proves that.

### Rendering a Surface That Contains `<MarkdownEditor>` (`markdownEditorModuleMock`)

The editor wraps CodeMirror 6, which measures DOM text to lay itself out. jsdom
returns zeros and CM6 throws (`textRange(...).getClientRects is not a function`),
so **every suite that renders a surface containing the editor must mock the
module** - Auto Run, Maestro Prompts, the memory viewer, and anything that
embeds them.

Use the one shared double rather than a per-suite stub:

```typescript
vi.mock('../../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});
```

`vi.mock` resolves its first argument from the file that CALLS it, so the module
path is spelled relative to the test file while the helper import is relative to
the same place - the two prefixes differ and that is expected.

The double is a plain `<textarea>` that also implements `MarkdownEditorHandle`
against that textarea: `getCaret`, `getSelectionRange`, `setSelection`,
`replaceRange`, `getScrollTop` / `setScrollTop`, and the scroll-percent pair all
do the real arithmetic. That matters - host code driving the editor imperatively
(tab insert, list continuation, undo restore, paste rewriting, scroll sync)
exercises its own logic instead of hitting no-op stubs, and `getByRole('textbox')`
/ `fireEvent.change` keep working unchanged. `setSearchMatches` is the one no-op:
painted decorations have no jsdom equivalent, so assert on the match COUNT and
the navigation state, never on highlight nodes.

Do not assert on CM6 typography from a test. The editor carries its font size in
the CodeMirror theme rather than an inline style, so a font-zoom test asserts on
the persisted scale the zoom control writes, not on `element.style.fontSize`.

### Mock Factories

#### Mock Session

```typescript
import type { SessionInfo } from '../../../shared/types';

const mockAgent = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
	id: 'agent-abc-123',
	name: 'Test Agent',
	toolType: 'claude-code',
	cwd: '/path/to/project',
	projectRoot: '/path/to/project',
	...overrides,
});
```

#### Mock Theme

```typescript
import type { Theme } from '../../../renderer/types';

const mockTheme: Theme = {
	id: 'test-theme',
	name: 'Test Theme',
	mode: 'dark',
	colors: {
		bgMain: '#1a1a1a',
		bgSidebar: '#242424',
		bgActivity: '#2a2a2a',
		textMain: '#ffffff',
		textDim: '#888888',
		accent: '#3b82f6',
		accentForeground: '#ffffff',
		border: '#333333',
		error: '#ef4444',
		success: '#22c55e',
		warning: '#f59e0b',
	},
};
```

#### Mock Toast

```typescript
import type { Toast } from '../../../renderer/stores/notificationStore';

function createToast(overrides: Partial<Toast> = {}): Toast {
	return {
		id: 'test-1',
		type: 'success',
		title: 'Test',
		message: 'Test message',
		timestamp: Date.now(),
		...overrides,
	};
}
```

### Mocking React-Markdown and Dependencies

Integration tests commonly mock the markdown rendering stack:

```typescript
vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => (
		<div data-testid="react-markdown">{children}</div>
	),
}));

vi.mock('remark-gfm', () => ({ default: {} }));

vi.mock('react-syntax-highlighter', () => ({
	Prism: ({ children }: { children: string }) => (
		<code data-testid="syntax-highlighter">{children}</code>
	),
}));

vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({
	vscDarkPlus: {},
	vs: {},
}));
```

---

## Rendering Patterns

### Rendering with LayerStackProvider

All components that use the modal system require `LayerStackProvider`:

```tsx
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';

const renderWithLayerStack = (ui: React.ReactElement) => {
	return render(<LayerStackProvider>{ui}</LayerStackProvider>);
};

// Usage:
renderWithLayerStack(
	<ConfirmModal theme={testTheme} message="Are you sure?" onConfirm={vi.fn()} onClose={vi.fn()} />
);
```

For components that need re-rendering with new props:

```tsx
const renderWithProvider = (ui: React.ReactElement) => {
	const result = render(<LayerStackProvider>{ui}</LayerStackProvider>);
	return {
		...result,
		rerender: (newUi: React.ReactElement) =>
			result.rerender(<LayerStackProvider>{newUi}</LayerStackProvider>),
	};
};
```

### renderHook + act Pattern

For testing hooks in isolation:

```typescript
import { renderHook, act } from '@testing-library/react';

it('should load settings on mount', async () => {
	const { result } = renderHook(() => useAppInitialization());

	await act(async () => {
		// trigger async effects
	});

	expect(result.current.someValue).toBe(expected);
});
```

### Testing Store Actions

```typescript
it('adds a toast', () => {
	const store = useNotificationStore.getState();
	store.addToast(createToast({ id: 'toast-1' }));
	expect(useNotificationStore.getState().toasts).toHaveLength(1);
});
```

---

## Timer Patterns

### Using Fake Timers

```typescript
beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

it('auto-dismisses toast after duration', () => {
	notifyToast({ color: 'theme', title: 'Test', message: 'Hi', duration: 5000 });

	expect(useNotificationStore.getState().toasts).toHaveLength(1);

	vi.advanceTimersByTime(5000);

	expect(useNotificationStore.getState().toasts).toHaveLength(0);
});
```

### Handling setTimeout in Components

Components using `setTimeout` or `requestAnimationFrame` need timers advanced:

```typescript
await act(async () => {
	vi.advanceTimersByTime(50); // FOCUS_AFTER_RENDER_DELAY_MS
});
```

---

## Integration Test Patterns

Integration tests live in `src/__tests__/integration/` and are excluded from the default test run. They test cross-component interactions.

### Example: AutoRun + Batch Processing

```typescript
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { LayerStackProvider } from '../../renderer/contexts/LayerStackContext';
import { AutoRun } from '../../renderer/components/AutoRun';

// Mock all external dependencies
vi.mock('react-markdown', () => ({ ... }));
vi.mock('../../renderer/components/AutoRunDocumentSelector', () => ({ ... }));

const renderWithProvider = (ui: React.ReactElement) => {
	const result = render(<LayerStackProvider>{ui}</LayerStackProvider>);
	return { ...result, rerender: ... };
};

it('locks editing during batch run', async () => {
	const ref = createRef<AutoRunHandle>();
	renderWithProvider(
		<AutoRun ref={ref} theme={mockTheme} batchRunState={runningState} ... />
	);

	// Verify the textarea is read-only
	const textarea = screen.getByRole('textbox');
	expect(textarea).toHaveAttribute('readOnly');
});
```

### Provider Integration

```typescript
it('syncs sessions across providers', async () => {
	// Setup mocks for IPC communication
	vi.mocked(window.maestro.process.spawn).mockResolvedValue({ pid: 111 });

	// Render with full provider tree
	render(
		<LayerStackProvider>
			<ComponentUnderTest />
		</LayerStackProvider>
	);

	// Interact and assert
	await act(async () => {
		fireEvent.click(screen.getByText('Connect'));
	});

	await waitFor(() => {
		expect(screen.getByText('Connected')).toBeInTheDocument();
	});
});
```

### Turn Recordings (one turn, three pipelines)

`src/__tests__/main/process-manager/recordings/` holds whole agent turns: the
stdout chunks as they arrived, the stderr, and how the process closed. Every
recording in `RECORDINGS` (`fixtures.ts`) is replayed through all three places
that run an agent, so a change that breaks a provider's turn fails in each:

| Harness                                                          | What it replays through                                      |
| ---------------------------------------------------------------- | ------------------------------------------------------------ |
| `recordings/turn-recordings.test.ts`                             | desktop: `StdoutHandler` + `ExitHandler`                     |
| `src/__tests__/cli/services/turn-recordings.cli.test.ts`         | the CLI: `spawnAgent`, with an `EXPECTED` entry per turn     |
| `src/__tests__/shared/maestro-lib/run/run-to-completion.test.ts` | the library: a real process (`fake-agent.mjs`) vs in-process |

Three kinds of recording, and the difference matters when one fails:

- **Synthetic** (`fixtures.ts`): hand-written Claude Code turns, one per edge
  case (a cut stream, a bad exit with an answer, an in-band error).
- **Captured** (`captured.ts`, `captured/*.json`): real turns from a real
  binary, byte for byte. Claude Code and OpenCode today.
- **Documented-format** (`documented.ts`): one normal turn per remaining
  provider, written from the wire format its parser documents. They prove the
  pipeline handles a well-formed turn for that provider. They do NOT prove the
  provider's current release still writes that format; only a capture does.

To capture a real turn on a machine where the provider is installed and logged
in:

```bash
node scripts/record-provider-turn.mjs --agent codex --out codex-normal.json
```

The tool starts the provider with Maestro's own arguments (planned by
`planSessionTurn`), in a clean environment, and records every chunk. `--resume
<session id>` records a resumed turn; `--stop SIGINT --stop-after <text>`
records a stopped one (SIGINT is the desktop Stop button, SIGTERM a CLI stop);
`--keep-env <NAME>` lets an API key or a config directory through. It trims a
Claude-style init event, points the working directory at `/project`, and
refuses to write a file that still contains a home directory path, the local
user name or an email address. Move the file into `captured/`, register it in
`captured.ts` with `fromCapture()`, and delete that provider's entry from
`documented.ts`. The CLI harness fails until the new recording has an
`EXPECTED` entry, on purpose.

---

## Test Skeleton Templates

### Pure Logic / Store / Service Test (`node` or `node-renderer`, Preferred)

Start here whenever logic does not require a real DOM. Renderer `.test.ts` suites automatically run in `node-renderer`.

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resetStore } from '../../helpers';
import { useMyStore } from '../../../renderer/stores/myStore';

describe('myStore', () => {
	beforeEach(() => {
		resetStore(useMyStore);
		vi.clearAllMocks();
	});

	it('updates state and preserves invariants on transition', () => {
		useMyStore.getState().addItem({ id: '1', name: 'Test' });
		expect(useMyStore.getState().items).toHaveLength(1);
	});
});
```

### Component Interaction Test (`jsdom`, Only When Real DOM Behavior Matters)

Use a `jsdom` component test when verifying real user interaction, keyboard/Escape/LayerStack flow, focus management, or security/confirmation gates - not for static rendering or prop-display checks.

```tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { MyModal } from '../../../renderer/components/MyModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { createMockTheme } from '../../helpers/mockTheme';

const renderWithProvider = (ui: React.ReactElement) =>
	render(<LayerStackProvider>{ui}</LayerStackProvider>);

describe('MyModal', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('confirms destructive action only after explicit confirmation', () => {
		const onConfirm = vi.fn();
		const onClose = vi.fn();
		renderWithProvider(
			<MyModal theme={createMockTheme()} onConfirm={onConfirm} onClose={onClose} />
		);

		fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
		expect(onConfirm).toHaveBeenCalledOnce();
	});
});
```

### Hook Test (`jsdom`, Only When Testing React Effects/Lifecycle)

Prefer seeding the real Zustand store with `resetAllStores()` / `resetStore()` over ad-hoc `vi.mock` selector doubles:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { resetAllStores } from '../../helpers';
import { useMyHook } from '../../../renderer/hooks/path/to/useMyHook';

describe('useMyHook', () => {
	beforeEach(() => {
		resetAllStores();
		vi.clearAllMocks();
	});

	it('runs the side effect when triggered', async () => {
		const { result } = renderHook(() => useMyHook());

		await act(async () => {
			await result.current.doSomething('new-value');
		});

		expect(result.current.someValue).toBe('new-value');
	});
});
```

---

## Key Testing Conventions

1. **Always wrap modal components** in `<LayerStackProvider>`.
2. **Isolate mock calls, implementations, and spies.** Use `vi.clearAllMocks()` in `beforeEach` and `vi.restoreAllMocks()` in `afterEach`. Clearing calls does not reset mock implementations; use `mockReset()` for a mock whose per-test implementation must not leak. Restore spies on shared adapter objects even when each test creates a new registry.
   Native ESM namespace exports are read-only. Before spying on a Node built-in, register a pass-through `vi.mock` factory that spreads `importOriginal()` into a mutable object, preserving real filesystem behavior (see `provider-translation-service.test.ts`).
3. **Reset Zustand stores** with `resetAllStores()` (or `resetStore` / `resetStores`) from `src/__tests__/helpers` since stores persist across tests.
4. **Use `vi.useFakeTimers()`** when testing timeouts, intervals, or debouncing.
5. **Mock `window.maestro`** at the setup level; override specific methods per test.
6. **Use `data-testid`** for elements that lack accessible roles.
7. **Prefer `screen.getByRole`** and `screen.getByText` for queries (follows Testing Library best practices).
8. **Use `waitFor`** for async assertions and `act` for state updates. Wait for the observable boundary being asserted: group-chat `idle` can precede its asynchronous history append, so poll the persisted history and all expected entry/usage assertions together rather than reading once after `idle`.
9. **Mock external libraries** (react-markdown, lucide-react) to avoid rendering complexity.
10. **Test file naming**: `ComponentName.test.tsx` for components, `useHookName.test.ts` for hooks, `storeName.test.ts` for stores.
