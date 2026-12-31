# Contributing to Maestro

NOTE: The project is currently changing rapidly, there's a high likelihood that PRs will be out of sync with latest code versions and may be hard to rebase.

Thank you for your interest in contributing to Maestro! This document provides guidelines, setup instructions, and practical guidance for developers.

For architecture details, see [ARCHITECTURE.md](ARCHITECTURE.md). For quick reference while coding, see [CLAUDE.md](CLAUDE.md).

## Core Goals

**Snappy interface and reduced battery consumption are fundamental goals for Maestro.** Every contribution should consider:

- **Responsiveness**: UI interactions should feel instant. Avoid blocking the main thread.
- **Battery efficiency**: Minimize unnecessary timers, polling, and re-renders.
- **Memory efficiency**: Clean up event listeners, timers, and subscriptions properly.

See [Performance Guidelines](#performance-guidelines) for specific practices.

## Table of Contents

- [Development Setup](#development-setup)
- [Project Structure](#project-structure)
- [Development Scripts](#development-scripts)
- [Testing](#testing)
- [Linting & Pre-commit Hooks](#linting--pre-commit-hooks)
- [Common Development Tasks](#common-development-tasks)
- [Encore Features (Feature Gating)](#encore-features-feature-gating)
- [Adding a New AI Agent](#adding-a-new-ai-agent)
- [Contributing Themes](#contributing-themes)
- [Code Style](#code-style)
- [Performance Guidelines](#performance-guidelines)
- [Debugging Guide](#debugging-guide)
- [Commit Messages](#commit-messages)
- [Pull Request Process](#pull-request-process) (includes [automated code review](#automated-code-review))
- [Branching & Release Strategy](#branching--release-strategy)
- [Building for Release](#building-for-release)
- [Documentation](#documentation)

## Development Setup

### Prerequisites

- Node.js 20+
- npm or yarn
- Git

### Getting Started

```bash
# Fork and clone the repository
git clone <your-fork-url>
cd maestro

# Install dependencies
npm install

# Run in development mode with hot reload
npm run dev
```

## Project Structure

```
maestro/
├── src/
│   ├── main/              # Electron main process (Node.js backend)
│   │   ├── index.ts       # Entry point, IPC handlers
│   │   ├── process-manager.ts
│   │   ├── preload.ts     # Secure IPC bridge
│   │   └── utils/         # Shared utilities
│   ├── renderer/          # React frontend (Desktop UI)
│   │   ├── App.tsx        # Main coordinator
│   │   ├── components/    # React components
│   │   ├── hooks/         # Custom React hooks
│   │   ├── services/      # IPC wrappers (git, process)
│   │   ├── contexts/      # React contexts
│   │   ├── constants/     # Themes, shortcuts, priorities
│   │   ├── types/         # TypeScript definitions
│   │   └── utils/         # Frontend utilities
│   ├── cli/               # CLI tool (maestro-cli)
│   │   ├── index.ts       # CLI entry point
│   │   ├── commands/      # Command implementations
│   │   ├── services/      # CLI services (storage, batch processor)
│   │   └── output/        # Output formatters (human, JSONL)
│   ├── shared/            # Shared code across processes
│   │   ├── theme-types.ts # Theme type definitions
│   │   └── templateVariables.ts # Template variable system
│   └── web/               # PWA assets and service worker registration
│       ├── public/        # Manifest, service worker, app icons
│       └── utils/         # Service worker registration and its logger
├── docs/                  # Mintlify documentation (hosted at docs.runmaestro.ai)
│   ├── docs.json          # Mintlify configuration and navigation
│   ├── screenshots/       # All documentation screenshots
│   ├── assets/            # Logos, icons, and static assets
│   └── *.md               # Documentation pages
├── build/                 # Application icons
├── .github/workflows/     # CI/CD automation
└── dist/                  # Build output (generated)
```

## Development Scripts

```bash
npm run dev            # Start dev server with hot reload (isolated data directory)
npm run dev:prod-data  # Start dev server using production data (requires closing production app)
npm run dev:demo       # Start in demo mode (fresh settings, isolated data)
npm run dev:web-desktop # Start browser (web-desktop) build dev server
npm run build          # Full production build (main + renderer + web-desktop + CLI)
npm run build:main     # Build main process + preload only (clears stale output first)
npm run build:renderer # Build renderer only
npm run build:web-desktop # Build browser (web-desktop) bundle only
npm run build:cli      # Build CLI tool only
npm run build:computer-history # Build the Computer History helper (needs the Rust toolchain)
npm start              # Start built application
npm run clean          # Clean build artifacts
npm run lint           # Run TypeScript type checking
npm run package        # Package for all platforms
npm run package:mac    # Package for macOS
npm run package:win    # Package for Windows
npm run package:linux  # Package for Linux
```

### Development Data Directories

By default, `npm run dev` uses an isolated data directory (`~/Library/Application Support/maestro-dev/`) separate from production. This allows you to run both dev and production instances simultaneously - useful when using the production Maestro to work on the dev instance.

| Command                 | Data Directory          | Can Run Alongside Production?  |
| ----------------------- | ----------------------- | ------------------------------ |
| `npm run dev`           | `maestro-dev/`          | ✅ Yes                         |
| `npm run dev:prod-data` | `maestro/` (production) | ❌ No - close production first |
| `npm run dev:demo`      | `/tmp/maestro-demo/`    | ✅ Yes                         |

**When to use each:**

- **`npm run dev`** - Default for most development. Start fresh or use dev-specific test data.
- **`npm run dev:prod-data`** - Test with your real sessions and settings. Must close production app first to avoid database lock conflicts.
- **`npm run dev:demo`** - Screenshots, demos, or testing with completely fresh state.

### Demo Mode

Use demo mode to run Maestro with a fresh, isolated data directory - useful for demos, testing, or screenshots without affecting your real settings:

```bash
npm run dev:demo
```

Demo mode stores all data in `/tmp/maestro-demo`. For a completely fresh start each time:

```bash
rm -rf /tmp/maestro-demo && npm run dev:demo
```

You can also specify a custom demo directory via environment variable:

```bash
MAESTRO_DEMO_DIR=~/Desktop/my-demo npm run dev
```

### Running Multiple Instances (Git Worktrees)

When working with multiple git worktrees, you can run Maestro instances in parallel by specifying different ports using the `VITE_PORT` environment variable:

```bash
# In the main worktree (uses default port 17173)
npm run dev

# In worktree 2 (in another directory and terminal)
VITE_PORT=17174 npm run dev

# In worktree 3
VITE_PORT=17175 npm run dev
```

This allows you to develop and test different branches simultaneously without port conflicts.

**Note:** The browser (web-desktop) dev server (`npm run dev:web-desktop`) runs on its own fixed port (5176).

**Pushing from a worktree whose `node_modules` may be reconciled in the background:** the `pre-push` hook runs `validate:push`, which invokes `prettier`, `tsc`, `eslint`, and `vitest` as bare commands resolved from `node_modules/.bin`. A package-manager install links those `.bin` shims last (after unpacking the package directories), so if an install is mid-flight the package exists but its shim is briefly absent and the push fails with a cryptic `command not found` (exit 127). The hook now preflights those four shims and fails with an actionable message instead, but the deterministic fix is to let the install settle first: run `npm ci`, confirm `ls node_modules/.bin/prettier` resolves, then push. Prefer that over hand-creating individual `.bin` symlinks, which masks a partial install rather than completing it.

## Testing

Maestro uses [Vitest](https://vitest.dev/) split across three projects (`vitest.config.mts`):

- **`node`** (`pool: 'forks'`): main process, CLI, shared modules, `maestro-p`, and web-server tests.
- **`node-renderer`** (`pool: 'threads'`, default for renderer/web `.test.ts` files): pure-logic renderer utils, stores, and `window.maestro`-only services that need no DOM.
- **`jsdom`** (`pool: 'forks'`, `.test.tsx` plus the opt-out list `rendererJsdomTs` in `vitest.node-renderer.mts`): React components and DOM/hook interaction tests only.

```bash
npm run test                                  # Run all unit tests
npm run test:watch                            # Watch mode (re-runs affected tests on save)
npx vitest run path/to/file.test.ts           # Run one or more specific test files
npx vitest run --project node-renderer        # Run a single Vitest project
npm run test:coverage                         # Run with v8 coverage report
```

While you work, run only the test files for what you changed. You do not need the full suite by hand before a push: the `pre-push` hook runs all of `validate:push`.

`npm run test`, `npm run lint`, `npm run lint:eslint` and `npm run validate:push` share one machine-wide lock (`scripts/heavy-check.mjs`), so runs from several worktrees queue instead of overloading the machine. The waiting run prints who holds the lock. Naming a test file (`npm run test -- src/path/to/file.test.ts`) skips the lock, and CI does not use it. When `validate:push` passes on a clean checkout, the hook skips a later push of the same tree with the same lockfile, installed packages and Node version.

### Writing Effective, Fast Tests

We optimize for **high-signal behavioral coverage and fast Windows/Linux CI**, not raw line-coverage numbers:

- **Test behavior that can actually regress:** state transitions, edge cases, persistence and recovery, IPC/CLI/provider contracts, security/trust boundaries, and specific bug regressions.
- **Skip low-value, high-overhead boilerplate:** do not add tests purely to bump line coverage - skip static copy/CSS/theme-token assertions, "renders with default props / hides when closed" component wrappers, TypeScript type-only checks, and mock-mirroring pass-through tests that only assert a thin wrapper forwards arguments.
- **Keep logic out of `jsdom` when possible:** `jsdom` costs ~2.4s per file just to boot on Windows CI. Extract non-trivial logic from React components into pure helpers, services, or Zustand store actions; renderer `.test.ts` suites automatically run in `node-renderer` with zero DOM overhead (only add a `.test.ts` file to `rendererJsdomTs` in `vitest.node-renderer.mts` if it needs `document.*`, `renderHook`, or `process.env` mutation). Reserve `jsdom` for real DOM, focus, keyboard, or component interaction flows.
- **Avoid avoidable runtime overhead:**
  - Import the defining module directly rather than pulling in large barrel files like `src/renderer/hooks/index.ts`.
  - Use `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync(...)` instead of real-clock `setTimeout` waits, and emit mock exit/completion events explicitly instead of waiting for fallback timeouts.
  - Pass `{ interval: 5 }` to `vi.waitFor(...)` when polling fast in-memory state (the default 50ms interval rounds up to ~100ms per tick on Windows).
  - Put temporary directories in `os.tmpdir()` (not inside the repo tree), keep repeated disk fixtures compact, and use `nodeSqliteBetterSqlite3Mock()` for SQLite tests rather than triggering real NTFS flushes on every loop iteration. Never disable `fsyncSync` or SQLite durability in production code.

For shared mocks, store resets, and full conventions, see [docs/agent-guides/TEST-PATTERNS.md](docs/agent-guides/TEST-PATTERNS.md).

### Test Organization

Tests live under `src/__tests__/` mirroring `src/` (with some co-located `__tests__/` folders next to modules):

```text
src/__tests__/
├── cli/           # CLI command and service tests (node)
├── main/          # Electron main process, IPC, parser, storage, plugin, Cue tests (node)
├── maestro-p/     # TUI driver and prompt tests (node)
├── renderer/      # Renderer utils, stores, services (node-renderer) and UI/hook tests (jsdom)
├── shared/        # Shared utility and contract tests (node)
└── web/           # Web/PWA tests
```

## Linting & Pre-commit Hooks

### Pre-commit Hooks

This project uses [Husky](https://typicode.github.io/husky/) and [lint-staged](https://github.com/lint-staged/lint-staged) to automatically format and lint staged files before each commit.

**How it works:**

1. When you run `git commit`, Husky triggers the pre-commit hook
2. lint-staged runs Prettier and ESLint only on your staged files
3. If there are unfixable errors, the commit is blocked
4. Fixed files are automatically re-staged

The hook caps filename argument batches at 6,000 characters so large commits in
long Windows worktree paths stay below `cmd.exe`'s command-line limit.
`lint-staged` processes every batch; no staged files or checks are skipped.

**Setup is automatic** - hooks are installed when you run `npm install` (via the `prepare` script).

**Bypassing hooks (emergency only):**

```bash
git commit --no-verify -m "emergency fix"
```

**Running lint-staged manually:**

```bash
npx lint-staged --max-arg-length 6000
```

**Troubleshooting:**

- **Hooks not running** - Check if `.husky/pre-commit` has executable permissions: `chmod +x .husky/pre-commit`
- **Wrong tool version** - Ensure `npx` is using local `node_modules`: delete `node_modules` and run `npm install`
- **Hook fails in CI/Docker** - The `prepare` script uses `husky || true` to gracefully skip in environments without `.git`

### Manual Linting

Run TypeScript type checking and ESLint to catch errors before building:

```bash
npm run lint           # TypeScript type checking (all configs: renderer, main, cli)
npm run lint:eslint    # ESLint code quality checks (React hooks, unused vars, etc.)
npm run lint:eslint -- --fix  # Auto-fix ESLint issues where possible
```

### TypeScript Linting

The TypeScript linter checks all three build configurations:

- `tsconfig.lint.json` - Renderer, web, and shared code
- `tsconfig.main.json` - Main process code
- `tsconfig.cli.json` - CLI tooling

### ESLint

ESLint is configured with TypeScript and React plugins (`eslint.config.mjs`):

- `react-hooks/rules-of-hooks` - Enforces React hooks rules
- `react-hooks/exhaustive-deps` - Enforces correct hook dependencies
- `@typescript-eslint/no-unused-vars` - Warns about unused variables
- `prefer-const` - Suggests const for never-reassigned variables

**When to run manual linting:**

- Pre-commit hooks handle staged files automatically
- Run full lint after significant refactors: `npm run lint && npm run lint:eslint`. Before an ordinary push, leave it to the `pre-push` hook
- When CI fails with type errors

**Common lint issues:**

- Unused imports or variables
- Type mismatches in function calls
- Missing required properties on interfaces
- React hooks called conditionally (must be called in same order every render)
- Missing dependencies in useEffect/useCallback/useMemo

## Common Development Tasks

### Adding a New UI Feature

1. **Plan the state** - Determine if it's per-agent or global
2. **Add state management** - In `useSettings.ts` (global) or agent state
3. **Create persistence** - Use wrapper function pattern for global settings
4. **Implement UI** - Follow Tailwind + theme color pattern
5. **Add keyboard shortcuts** - In `shortcuts.ts` and `App.tsx`
6. **Test focus flow** - Ensure Escape key navigation works

### Adding a New Modal

1. Create component in `src/renderer/components/`
2. Add priority in `src/renderer/constants/modalPriorities.ts`:
   ```typescript
   MY_MODAL: 600,
   ```
3. Register with layer stack (see [ARCHITECTURE.md](ARCHITECTURE.md#layer-stack-system))
4. Use proper ARIA attributes:
   ```typescript
   <div role="dialog" aria-modal="true" aria-label="My Modal">
   ```

### Adding Keyboard Shortcuts

1. Add definition in `src/renderer/constants/shortcuts.ts`:

   ```typescript
   myShortcut: { id: 'myShortcut', label: 'My Action', keys: ['Meta', 'k'] },
   ```

2. Add handler in `App.tsx` keyboard event listener:
   ```typescript
   else if (isShortcut(e, 'myShortcut')) {
     e.preventDefault();
     // Handler code
   }
   ```

**Supported modifiers:** `Meta` (Cmd/Win), `Ctrl`, `Alt`, `Shift`
**Arrow keys:** `ArrowLeft`, `ArrowRight`, `ArrowUp`, `ArrowDown`

### Adding a New Setting

1. Add state in `useSettings.ts`:

   ```typescript
   const [mySetting, setMySettingState] = useState(defaultValue);
   ```

2. Create wrapper function:

   ```typescript
   const setMySetting = (value) => {
   	setMySettingState(value);
   	window.maestro.settings.set('mySetting', value);
   };
   ```

3. Load in useEffect:

   ```typescript
   const saved = await window.maestro.settings.get('mySetting');
   if (saved !== undefined) setMySettingState(saved);
   ```

4. Add to return object and export.

### Adding a Slash Command

Slash commands are now **Custom AI Commands** defined in Settings, not in code. They are prompt macros that get substituted and sent to the AI agent.

To add a built-in slash command that users see by default, add it to the Custom AI Commands default list in `useSettings.ts`. Each command needs:

```typescript
{
  command: '/mycommand',
  description: 'Does something useful',
  prompt: 'The prompt text with {{TEMPLATE_VARIABLES}}',
}
```

For commands that need programmatic behavior (not just prompts), handle them in `App.tsx` where slash commands are processed before being sent to the agent.

### Adding Bundled AI Command Sets (Spec-Kit / OpenSpec Pattern)

Maestro bundles two spec-driven workflow systems. To add a similar bundled command set:

<!-- doc-refs-ignore:start -->

1. **Create prompts directory**: `src/prompts/my-workflow/`
2. **Add command markdown files**: `my-workflow.command1.md`, `my-workflow.command2.md`
3. **Create index.ts**: Export command definitions with IDs, slash commands, descriptions, and prompts
4. **Create metadata.json**: Track source version, commit SHA, and last refreshed date
5. **Create manager**: `src/main/my-workflow-manager.ts` (handles loading, saving, refreshing)
6. **Add IPC handlers**: In `src/main/index.ts` for get/set/refresh operations
7. **Add preload API**: In a new module under `src/main/preload/` to expose to renderer
8. **Create UI panel**: Similar to `OpenSpecCommandsPanel.tsx` or `SpecKitCommandsPanel.tsx`
9. **Add to extraResources**: In `package.json` build config for all platforms
10. **Create refresh script**: `scripts/refresh-my-workflow.mjs`

<!-- doc-refs-ignore:end -->

Reference the existing Spec-Kit (`src/prompts/speckit/`, `src/main/speckit-manager.ts`) and OpenSpec (`src/prompts/openspec/`, `src/main/openspec-manager.ts`) implementations.

### Adding a New Theme

Maestro has 16 themes across 3 modes: dark, light, and vibe.

Add to `src/renderer/constants/themes.ts`:

```typescript
'my-theme': {
  id: 'my-theme',
  name: 'My Theme',
  mode: 'dark',  // 'dark', 'light', or 'vibe'
  colors: {
    bgMain: '#...',           // Main background
    bgSidebar: '#...',        // Sidebar background
    bgActivity: '#...',       // Activity/hover background
    border: '#...',           // Border color
    textMain: '#...',         // Primary text
    textDim: '#...',          // Secondary/dimmed text
    accent: '#...',           // Accent color
    accentDim: 'rgba(...)',   // Dimmed accent (with alpha)
    accentText: '#...',       // Text in accent contexts
    accentForeground: '#...', // Text ON accent backgrounds (contrast)
    success: '#...',          // Success state (green)
    warning: '#...',          // Warning state (yellow/orange)
    error: '#...',            // Error state (red)
  }
}
```

Then add the ID to `ThemeId` type in `src/shared/theme-types.ts` and to the `isValidThemeId` function.

### Adding an IPC Handler

1. Add handler in `src/main/index.ts`:

   ```typescript
   ipcMain.handle('myNamespace:myAction', async (_, arg1, arg2) => {
   	// Implementation
   	return result;
   });
   ```

2. Expose in the matching module under `src/main/preload/`:

   ```typescript
   myNamespace: {
     myAction: (arg1, arg2) => ipcRenderer.invoke('myNamespace:myAction', arg1, arg2),
   },
   ```

3. Add types to `MaestroAPI` interface in preload.ts.

## Encore Features (Feature Gating)

Encore Features is Maestro's system for optional, user-toggled features - powerful but not essential for every user, and disabled by default.

They ship as **built-in (first-party) plugins**, listed in the same catalog as community plugins under the Settings tab labelled **Plugins**. The gating idea is unchanged and the flags below are still how a feature is turned on and off; what changed is that the tile, its description, and its settings body are declared in the plugin registry rather than hand-written into the settings modal. See [[CLAUDE-PLUGINS.md]] for the plugin system itself.

### When to Use Encore Features

Consider making your feature an Encore Feature when:

- It adds significant UI surface area (new modals, panels, shortcuts) that not all users need
- It integrates with external services or has resource overhead
- It's experimental or targeting a niche workflow
- It would clutter the interface for users who don't want it

**When disabled, an Encore Feature must be completely invisible** - no keyboard shortcuts, no menu items, no command palette entries.

### Architecture

Encore Features are managed through a single settings object:

```typescript
// src/renderer/types/index.ts
export interface EncoreFeatureFlags {
	directorNotes: boolean;
	// Add new features here
}
```

The flags persist via `window.maestro.settings`, with defaults in `src/renderer/stores/settingsStore.ts`. The **Plugins** tab (`Settings/tabs/EncoreTab`, which renders the Extensions marketplace) draws one tile per feature from `FIRST_PARTY_PLUGIN_DEFINITIONS` in `src/shared/plugins/first-party.ts`; each tile's detail pane owns that feature's own settings, keyed by its Encore flag.

> [!NOTE]
> The tab's internal id is still `encore` (deep links and the persisted last-tab depend on it) even though it is labelled **Plugins** in the UI.

### Adding a New Encore Feature

1. **Add the flag** to `EncoreFeatureFlags` in `src/renderer/types/index.ts`:

   ```typescript
   export interface EncoreFeatureFlags {
   	directorNotes: boolean;
   	myFeature: boolean; // Add here
   }
   ```

2. **Set the default** in `DEFAULT_ENCORE_FEATURES` (`src/renderer/stores/settingsStore.ts`) - always default to `false`:

   ```typescript
   const DEFAULT_ENCORE_FEATURES: EncoreFeatureFlags = {
   	directorNotes: false,
   	myFeature: false,
   };
   ```

3. **Register the tile** by adding a `FirstPartyPluginDefinition` to `src/shared/plugins/first-party.ts` and listing it in `FIRST_PARTY_PLUGIN_DEFINITIONS`. Set `encoreFlag` to the flag from step 1 - that is what binds the tile's enable/disable control to your feature. Give it a `name`, `description`, `category`, and `releaseDate`; these are what the user reads in the catalog, so write the description for them rather than for the codebase. Declare any `permissions` and `backgroundServices` the feature actually uses.

   If the feature needs its own options, render them into the tile's **Settings** sub-tab: add a section component under `Settings/tabs/EncoreTab/components/` and wire it into the `settingsBodies` map keyed by your Encore flag. Do not add a separate list entry to the settings modal - the marketplace tile is the only surface.

4. **Gate all access points** - the feature must be invisible when disabled:
   - **Keyboard shortcuts** (`useMainKeyboardHandler.ts`): Guard with `ctx.encoreFeatures?.myFeature`
   - **App.tsx**: Conditionally pass callbacks and render modals based on `encoreFeatures.myFeature`
   - **SessionList hamburger menu**: Make the setter optional and conditionally render the menu item
   - **Quick Actions** (`QuickActionsModal.tsx`): Pass `undefined` for the handler when disabled

5. **Update tests** - add a `src/__tests__/shared/plugins/<feature>-first-party*.test.ts` covering the definition (flag binding, declared permissions, background services), following the existing per-feature files there. Add behavioral tests only if the feature contributes non-trivial settings logic.

6. **Document it** - add a row to the table in [docs/encore-features.md](docs/encore-features.md), and give the feature its own page if it has more than a paragraph of behavior worth explaining.

### Existing Encore Features

Nine features ship this way. `FIRST_PARTY_PLUGIN_DEFINITIONS` in `src/shared/plugins/first-party.ts` is the source of truth for the list, its display order, and each entry's description.

| Feature          | Flag             | Description                                                                     |
| ---------------- | ---------------- | ------------------------------------------------------------------------------- |
| Usage & Stats    | `usageStats`     | Records query and Auto Run activity, and unlocks the Usage Dashboard            |
| Director's Notes | `directorNotes`  | AI-generated synopsis of work across sessions                                   |
| Maestro Cue      | `maestroCue`     | Event-driven automation on timers, file changes, and completions                |
| Concerto         | `concerto`       | Agents answer with interactive views, plus always-on-top Cadenza HUD cards      |
| Maestro Symphony | `symphony`       | Contribute to open source through curated repositories                          |
| Groups+          | `groupsPlus`     | Group folders, icons, and label colors                                          |
| Pianola          | `pianola`        | Autonomous manager agent that answers or escalates other agents' prompts        |
| Coworking        | `coworking`      | Per-agent MCP server exposing terminal scrollback and browser tabs              |
| OpenCode Server  | `opencodeServer` | Runs local OpenCode via a shared `opencode serve` process rather than per-spawn |

<!-- Keep this table in sync with FIRST_PARTY_PLUGIN_DEFINITIONS and docs/encore-features.md. -->

`plugins` is a flag in the same object but is not a feature tile: it turns on loading of **community** plugins. Built-in features work with it off.

## Adding a New AI Agent

Maestro supports multiple AI coding agents. Each agent has different capabilities that determine which UI features are available. For detailed architecture, see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md).

### Agent Capability Checklist

Before implementing, investigate the agent's CLI to determine which capabilities it supports:

| Capability          | Question to Answer                               | Example                                      |
| ------------------- | ------------------------------------------------ | -------------------------------------------- |
| **Session Resume**  | Can the provider resume a previous conversation? | `--resume <id>`, `--session <id>`            |
| **Read-Only Mode**  | Is there a plan/analysis-only mode?              | `--permission-mode plan`, `--agent plan`     |
| **JSON Output**     | Does it emit structured JSON?                    | `--output-format json`, `--format json`      |
| **Session ID**      | Does output include a session identifier?        | `session_id`, `sessionID` in JSON            |
| **Image Input**     | Can you send images to the agent?                | `--input-format stream-json`, `-f image.png` |
| **Slash Commands**  | Are there discoverable commands?                 | Emitted in init message                      |
| **Session Storage** | Does the provider persist sessions to disk?      | `~/.agent/sessions/`                         |
| **Cost Tracking**   | Is it API-based with costs?                      | Cloud API vs local model                     |
| **Usage Stats**     | Does it report token counts?                     | `tokens`, `usage` in output                  |
| **Batch Mode**      | Does it run per-message or persistently?         | `--print` vs interactive                     |

### Implementation Steps

#### 1. Add Agent Definition

In `src/main/agents/definitions.ts`, add to `AGENT_DEFINITIONS`:

```typescript
{
  id: 'my-agent',
  name: 'My Agent',
  binaryName: 'myagent',
  command: 'myagent',
  args: ['--json'],  // Base args for batch mode
},
```

#### 2. Define Capabilities

In `src/main/agents/capabilities.ts`:

```typescript
'my-agent': {
  supportsResume: true,              // Set based on investigation
  supportsReadOnlyMode: false,       // Set based on investigation
  supportsJsonOutput: true,
  supportsSessionId: true,
  supportsImageInput: false,
  supportsSlashCommands: false,
  supportsSessionStorage: false,
  supportsCostTracking: false,       // true for API-based agents
  supportsUsageStats: true,
  supportsBatchMode: true,
  supportsStreaming: true,
},
```

#### 3. Implement Output Parser

In `src/main/parsers/agent-output-parser.ts`, add a parser for the agent's JSON format:

```typescript
class MyAgentOutputParser implements AgentOutputParser {
	parseJsonLine(line: string): ParsedEvent {
		const msg = JSON.parse(line);
		return {
			type: msg.type,
			sessionId: msg.session_id, // Agent-specific field name
			text: msg.content, // Agent-specific field name
			tokens: msg.usage, // Agent-specific field name
		};
	}
}
```

#### 4. Configure CLI Arguments

Add argument builders for capability-driven flags:

```typescript
// In agent definition
resumeArgs: (sessionId) => ['--resume', sessionId],
readOnlyArgs: ['--read-only'],  // If supported
jsonOutputArgs: ['--format', 'json'],
batchModePrefix: ['run'],  // If needed (e.g., 'myagent run "prompt"')
```

#### 5. Implement Session Storage (Optional)

If the agent persists sessions to disk:

```typescript
class MyAgentSessionStorage implements AgentSessionStorage {
	async listSessions(projectPath: string): Promise<AgentSession[]> {
		// Read from agent's session directory
	}

	async readSession(projectPath: string, sessionId: string): Promise<Message[]> {
		// Parse session file format
	}
}
```

#### 6. Test the Integration

```bash
# 1. Verify agent detection
npm run dev
# Check Settings → AI Agents shows your agent

# 2. Test new session
# Create session with your agent, send a message

# 3. Test JSON parsing
# Verify response appears correctly in UI

# 4. Test resume (if supported)
# Close and reopen tab, send follow-up message

# 5. Test read-only mode (if supported)
# Toggle read-only, verify agent refuses writes
```

### UI Feature Availability

Based on capabilities, these UI features are automatically enabled/disabled:

| Feature            | Required Capability      | Component            |
| ------------------ | ------------------------ | -------------------- |
| Read-only toggle   | `supportsReadOnlyMode`   | InputArea            |
| Image attachment   | `supportsImageInput`     | InputArea            |
| Session browser    | `supportsSessionStorage` | RightPanel           |
| Resume button      | `supportsResume`         | AgentSessionsBrowser |
| Cost widget        | `supportsCostTracking`   | MainPanel            |
| Token display      | `supportsUsageStats`     | MainPanel, TabBar    |
| Session ID pill    | `supportsSessionId`      | MainPanel            |
| Slash autocomplete | `supportsSlashCommands`  | InputArea            |

### Supported Agents Reference

| Agent         | Resume                       | Read-Only                   | JSON | Images | Sessions                       | Cost                    | Status      |
| ------------- | ---------------------------- | --------------------------- | ---- | ------ | ------------------------------ | ----------------------- | ----------- |
| Claude Code   | ✅ `--resume`                | ✅ `--permission-mode plan` | ✅   | ✅     | ✅ `~/.claude/`                | ✅                      | ✅ Complete |
| Codex         | ✅ `exec resume`             | ✅ `--sandbox read-only`    | ✅   | ✅     | ✅ `~/.codex/`                 | ❌ (tokens only)        | ✅ Complete |
| OpenCode      | ✅ `--session`               | ✅ `--agent plan`           | ✅   | ✅     | ✅ `~/.local/share/opencode/`  | ✅                      | ✅ Complete |
| Factory Droid | ✅ `-s, --session-id`        | ✅ (default mode)           | ✅   | ✅     | ✅ `~/.factory/`               | ❌ (tokens only)        | ✅ Complete |
| Copilot-CLI   | ✅ `--resume` / `--continue` | ✅ permission rules         | ✅   | ✅     | ✅ `~/.copilot/session-state/` | ❌ (not exposed by CLI) | 🧪 Beta     |
| Gemini CLI    | TBD                          | TBD                         | TBD  | TBD    | TBD                            | ✅                      | 📋 Planned  |

For detailed implementation guide, see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md).

## Contributing Themes

Theme definitions live in `src/shared/themes.ts` (colors and palettes) and
`src/shared/theme-types.ts` (the `ThemeId` union). To add a theme, add the
definition in both files and update `src/__tests__/renderer/constants/themes.test.ts`.

For theme screenshots and the showcase workflow (launching the app against
curated demo data, in a specific theme, at a screenshot-ready window size), see
[THEMES.md - Showcase Mode](THEMES.md#showcase-mode).

## Code Style

### TypeScript

- Strict mode enabled
- Interface definitions for all data structures
- Export types via `preload.ts` for renderer

### React Components

- Functional components with hooks
- Keep components focused and small
- Use Tailwind for layout, inline styles for theme colors
- Maintain keyboard accessibility
- Use `tabIndex={-1}` + `outline-none` for programmatic focus

### Security

- **Always use `execFileNoThrow`** for external commands (never shell-based execution)
- Keep context isolation enabled
- Use preload script for all IPC
- Sanitize all user inputs
- Use `spawn()` with `shell: false`

## Performance Guidelines

Maestro prioritizes a snappy interface and minimal battery consumption. Follow these guidelines:

### React Rendering

- **Memoize expensive computations** with `useMemo` - especially sorting, filtering, and transformations
- **Use Maps for lookups** instead of `Array.find()` in loops (O(1) vs O(n))
- **Batch state updates** - use the `useBatchedSessionUpdates` hook for high-frequency IPC updates
- **Avoid creating objects/arrays in render** - move static objects outside components or memoize them

```typescript
// Bad: O(n) lookup in every iteration
agents.filter((a) => {
	const group = groups.find((g) => g.id === a.groupId); // O(n) per agent
	return group && !group.collapsed;
});

// Good: O(1) lookup with memoized Map
const groupsById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
agents.filter((a) => {
	const group = groupsById.get(a.groupId); // O(1)
	return group && !group.collapsed;
});
```

### Timers & Intervals

- **Prefer longer intervals** - 3 seconds instead of 1 second for non-critical updates
- **Use `setTimeout` sparingly** - consider if the delay is truly necessary
- **Clean up all timers** in `useEffect` cleanup functions
- **Avoid polling** - use event-driven updates via IPC when possible

```typescript
// RightPanel.tsx uses 3-second intervals for elapsed time updates
intervalRef.current = setInterval(updateElapsed, 3000); // Not 1000ms
```

### Memory & Cleanup

- **Remove event listeners** in cleanup functions
- **Clear Maps and Sets** when no longer needed
- **Use WeakMap/WeakSet** for caches that should allow garbage collection
- **Limit log buffer sizes** - truncate old entries when buffers grow large

### IPC & Data Transfer

- **Batch IPC calls** - combine multiple small calls into fewer larger ones
- **Debounce persistence** - use `useDebouncedPersistence` for settings that change frequently
- **Stream large data** - don't load entire files into memory when streaming is possible

### Profiling

**React DevTools (Standalone):** For profiling React renders and inspecting component trees:

```bash
# Install globally (once)
npm install -g react-devtools

# Launch the standalone app
npx react-devtools
```

Then run `npm run dev` - the app auto-connects (connection script in `src/renderer/index.html`).

**Tabs:**

- **Components** - Inspect React component tree, props, state, hooks
- **Profiler** - Record and analyze render performance, identify unnecessary re-renders

**Profiler workflow:**

1. Click the record button (blue circle)
2. Interact with the app (navigate, type, scroll)
3. Stop recording
4. Analyze the flame graph for:
   - Components that render too often
   - Render times per component
   - Why a component rendered (props/state/hooks changed)

**Chrome DevTools Performance tab** (`Cmd+Option+I` → Performance):

1. Record during the slow operation
2. Look for long tasks (>50ms) blocking the main thread
3. Identify expensive JavaScript execution or layout thrashing

## Debugging Guide

### Focus Not Working

1. Add `tabIndex={0}` or `tabIndex={-1}` to element
2. Add `outline-none` class to hide focus ring
3. Use `ref={(el) => el?.focus()}` for auto-focus
4. Check for `e.stopPropagation()` blocking events

### Settings Not Persisting

1. Ensure wrapper function calls `window.maestro.settings.set()`
2. Check loading code in `useSettings.ts` useEffect
3. Verify the key name matches in both save and load

### Modal Escape Not Working

1. Register modal with layer stack (don't handle Escape locally)
2. Check priority in `modalPriorities.ts`
3. Use ref pattern to avoid re-registration:
   ```typescript
   const onCloseRef = useRef(onClose);
   onCloseRef.current = onClose;
   ```

### Theme Colors Not Applying

1. Use `style={{ color: theme.colors.textMain }}` instead of Tailwind color classes
2. Check theme prop is passed to component
3. Never use hardcoded hex colors for themed elements

### Process Output Not Showing

1. Check agent ID matches (with `-ai` or `-terminal` suffix)
2. Verify `onData` listener is registered
3. Check process spawned successfully (check pid > 0)
4. Look for errors in DevTools console

### DevTools

**Electron DevTools:** Open via Quick Actions (`Cmd+K` → "Toggle DevTools") or set `DEBUG=true` env var.

## Commit Messages

Use conventional commits:

```
feat: new feature
fix: bug fix
docs: documentation changes
refactor: code refactoring
test: test additions/changes
chore: build process or tooling changes
```

Example: `feat: add context usage visualization`

## Pull Request Process

### Automated Code Review

PRs are automatically reviewed by two AI-powered tools:

**[CodeRabbit](https://coderabbit.ai)** - Line-level code review. When you open or update a PR, CodeRabbit will:

- Post a **PR summary** with a walkthrough of changes
- Leave **inline review comments** on potential issues
- Provide a **sequence diagram** for complex changes

| Command                       | Effect                                          |
| ----------------------------- | ----------------------------------------------- |
| `@coderabbitai review`        | Trigger a full review (useful for existing PRs) |
| `@coderabbitai summary`       | Regenerate the PR summary                       |
| `@coderabbitai resolve`       | Resolve all CodeRabbit review comments          |
| `@coderabbitai configuration` | Show current repo settings                      |

You can reply to any CodeRabbit comment to ask follow-up questions - it responds conversationally.

**[Greptile](https://greptile.com)** - Codebase-aware review with deeper architectural context. Greptile indexes the full repo and reviews PRs with understanding of how changes relate to the broader codebase.

| Command     | Effect                                                        |
| ----------- | ------------------------------------------------------------- |
| `@greptile` | Ask Greptile a question or request a review in any PR comment |

Reply to Greptile comments the same way you would CodeRabbit.

### Before Opening a PR

All PRs must pass these checks before review:

1. **Linting passes** - Run both TypeScript and ESLint checks:

   ```bash
   npm run lint           # TypeScript type checking
   npm run lint:eslint    # ESLint code quality
   ```

2. **Tests pass** - The `pre-push` hook runs both lint checks and the full test suite, so a branch you pushed without `--no-verify` has passed them. To run the suite on its own:

   ```bash
   npm test
   ```

3. **Manual testing** - Test affected features in the running app:

   ```bash
   npm run dev
   ```

   Verify that:
   - Your feature works as expected
   - Related features still work (keyboard shortcuts, focus flow, themes)
   - No console errors in DevTools (`Cmd+Option+I`)
   - UI renders correctly across different themes (try at least one dark and one light)

### PR Checklist

- [ ] Linting passes (`npm run lint && npm run lint:eslint`)
- [ ] Tests pass (`npm test`)
- [ ] Manually tested affected features
- [ ] Screenshots attached in the PR description showing every new or modified UI / UX component and key steps of the user flow (required for all UI / UX changes)
- [ ] No new console warnings or errors
- [ ] Documentation updated if needed (code comments, README, or `docs/`)
- [ ] Commit messages follow [conventional format](#commit-messages)

### Opening the PR

1. Create a feature branch from `main`
2. Make your changes following the code style
3. Complete the checklist above
4. Push and open a PR with a clear description:
   - What the change does
   - Why it's needed
   - How to test it
   - Screenshots for UI changes
5. CodeRabbit will automatically review your PR
6. Address any CodeRabbit and maintainer feedback

## Branching & Release Strategy

Maestro uses a two-branch release model with **odd/even version numbering**. The
minor (`Y` in `X.Y.Z`) says which line a version belongs to:

| Branch | Version Pattern | Audience                                                | Example  |
| ------ | --------------- | ------------------------------------------------------- | -------- |
| `main` | `X.EVEN.z`      | All users (stable)                                      | 1.0.x    |
| `rc`   | `X.ODD.z-RC`    | Users who opt into "beta and release candidate updates" | 1.1.x-RC |

Before 1.0 the parity was the other way round (stable `0.17.x`, RC `0.18.x-RC`).
It flipped at 1.0 so that `1.0.0` itself sits on the stable (even) line.

### How It Works

- **`main`** is the stable branch. Releases from `main` go to all users via the standard update channel.
- **`rc`** (release candidate) is the pre-release branch. Releases from `rc` go only to users who have opted into beta/RC updates in their settings.
- New features and larger changes land on `rc` first, where they get soak time with early adopters.
- Targeted fixes and battle-tested features can be **cherry-picked** from `rc` to `main` as patch releases.

### Version Lifecycle

When `rc` is mature and ready to become the next stable release:

1. `rc` merges into `main`.
2. `main` bumps to the next **even** minor version (e.g., 1.0.x → 1.2.0).
3. `rc` bumps to the next **odd** minor version (e.g., 1.1.x-RC → 1.3.0-RC).

```
Example timeline:
  main: 1.0.0 → 1.0.1 → 1.0.2 ──────────────────────────→ 1.2.0 (rc merged in)
  rc:   1.1.0-RC → 1.1.1-RC → 1.1.2-RC (merge) → 1.3.0-RC (new rc cycle)
```

### Branch Guards

Two automated guards keep the in-soak `rc` line from reaching `main` outside of a
planned release. They exist because on 2026-07-04 the routine `main` -> `rc` sync
made `rc` a descendant of `main`, which silently made `main` **fast-forwardable**
to `rc`. The next push moved `main` onto the `rc` line and shipped nothing, but
left `main` carrying every in-soak feature for 19 days before anyone noticed.

- `.husky/pre-push` blocks the push locally, before the test suite runs.
- `.github/workflows/guard-main-not-rc.yml` is the backstop that `--no-verify`,
  another machine, or a web-UI merge cannot skip.

Each guard applies two checks to anything landing on `main`:

| Check                                             | Bypassable?                     | Catches                                                            |
| ------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------ |
| 1. `package.json` must not be an `-RC` version    | **No, never**                   | An accidental fast-forward, which drags `rc`'s `-RC` version along |
| 2. Must not add 10+ commits that `rc` already has | Yes, for the declared promotion | `rc` history being absorbed into `main`                            |

Check 1 is what separates an accident from a release: an accidental sync carries
`X.ODD.z-RC`, while a real promotion has already been bumped to its GA version.

**Merging `main` into `rc` is unaffected.** Only the `rc` -> `main` direction is
guarded, so the usual "mirror safe fixes into rc" flow needs no special handling.

### Cutting the Release Over (rc -> main)

Run this when `rc` has soaked long enough to become the next stable release. The
version bump comes **before** the merge, because guard check 1 is not bypassable.

1. Branch off `rc` and bump to the GA version there:

   ```bash
   git checkout rc && git pull
   git checkout -b release/1.2.0
   # set package.json version to the next EVEN minor, e.g. 1.1.5-RC -> 1.2.0
   git commit -am "chore(version): set version to 1.2.0"
   ```

2. Open a PR from `release/X.EVEN.0` into `main`. Put the marker
   `[release-promotion]` in the merge commit message so guard check 2 lets the
   `rc` history through. Without it CI fails with "rc reached main".

3. If you push the promotion from your machine rather than merging in the web UI,
   set the matching local override:

   ```bash
   MAESTRO_ALLOW_RC_TO_MAIN=1 git push origin main
   ```

4. Tag the GA release off `main`. Releases are tag-triggered, so nothing ships
   until this step:

   ```bash
   git tag v1.2.0 && git push origin v1.2.0
   ```

5. Start the next RC cycle by bumping `rc` to the next ODD minor:

   ```bash
   git checkout rc
   # set package.json version to e.g. 1.3.0-RC
   git commit -am "chore(version): set version to 1.3.0-RC"
   ```

From here the cycle repeats: aggressive work lands on `rc`, safe fixes land on
`main` and get mirrored into `rc` via the normal `main` -> `rc` merge.

### PR Target Branch

- **Bug fixes and small improvements**: Target `main` (cherry-pick to `rc` if relevant).
- **New features and larger changes**: Target `rc`.
- If unsure, target `rc` - it's easier to cherry-pick a stable change to `main` than to untangle a premature merge.

### Release Tags

Tags follow the pattern `vMAJOR.MINOR.PATCH`: an even minor for stable, an odd minor with an `-RC` suffix for release candidates. `node scripts/release.mjs tag` and `bump` refuse a version whose minor parity does not match its branch. Tags with `-RC` suffix (e.g., `v1.1.0-RC`) are automatically marked as pre-releases on GitHub. The update checker in Maestro uses tag naming to route updates to the correct channel.

## Building for Release

### 0. Refresh AI Command Prompts (Optional)

Before releasing, check if the upstream spec-kit and OpenSpec repositories have updates:

```bash
# Refresh GitHub's spec-kit prompts
npm run refresh-speckit

# Refresh Fission-AI's OpenSpec prompts
npm run refresh-openspec
```

These scripts fetch the latest prompts from their respective repositories:

- **Spec-Kit**: [github/spec-kit](https://github.com/github/spec-kit) → `src/prompts/speckit/`
- **OpenSpec**: [Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec) → `src/prompts/openspec/`

Custom Maestro-specific prompts (`/speckit.implement`, `/openspec.implement`, `/openspec.help`) are never overwritten by the refresh scripts.

Review any changes with `git diff` before committing.

### 1. Prepare Icons

Place icons in `build/` directory:

- `icon.icns` - macOS (512x512 or 1024x1024)
- `icon.ico` - Windows (256x256)
- `icon.png` - Linux source image (512x512 or larger). Also shipped as `<resources>/icon.png` and set as the window icon at runtime (`src/main/app-lifecycle/app-icon.ts`), since a Linux binary carries no embedded icon. Linux packages also install the sizes in `build/icons/`. `desktopName` in `package.json` must stay in sync with the `.desktop` entry so the desktop links running windows to it.

After you update `icon.png`, regenerate `build/icons/`. See [build/README.md](build/README.md#generate-the-icons).

### 2. Update Version

Update in `package.json`:

```json
{
	"version": "X.Y.Z"
}
```

### 3. Build Distributables

```bash
npm run package           # All platforms
npm run package:mac       # macOS (.dmg, .zip)
npm run package:win       # Windows (.exe)
npm run package:linux     # Linux (.AppImage, .deb, .rpm)
```

Output in `release/` directory.

The `package*` scripts also build the Computer History helper (`native/maestro-computer-history`), so they need the Rust toolchain. Packaging fails when the helper is missing from the package. To package without it anyway, set `MAESTRO_ALLOW_MISSING_COMPUTER_HISTORY_HELPER=1` and run `electron-builder` directly.

The macOS DMG window (background art, icon positions) comes from `build.dmg` in `package.json` and `build/dmg/background.svg`. After you edit the SVG, run `npm run dmg:background` (macOS, needs `brew install librsvg`) and commit the new `background.tiff`.

### GitHub Actions

Create a release tag to trigger automated builds:

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

GitHub Actions builds all four platforms, attaches the 16 files to the release's
curated draft, and publishes it. Releases are normally cut by agents following
[docs/agent-guides/RELEASE-RUNBOOK.md](docs/agent-guides/RELEASE-RUNBOOK.md) and
`scripts/release.mjs`, which check the draft and CI before pushing a tag.

## Documentation

User documentation is hosted on [Mintlify](https://mintlify.com) at **[docs.runmaestro.ai](https://docs.runmaestro.ai)**. The source files live in the `docs/` directory.

### Documentation Structure

```
docs/
├── docs.json              # Mintlify configuration (navigation, theme, links)
├── index.md               # Homepage
├── screenshots/           # All documentation screenshots (PNG format)
├── assets/                # Logos, icons, favicons
├── about/                 # Overview and background pages
│   └── overview.md
└── *.md                   # Feature and reference pages
```

### Page Organization

Pages are organized by topic in `docs.json` under `navigation.dropdowns`:

| Group               | Pages                                                                                                                                                    | Purpose                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **Overview**        | index, about/overview, features, screenshots                                                                                                             | Introduction and feature highlights          |
| **Getting Started** | installation, getting-started                                                                                                                            | Onboarding new users                         |
| **Usage**           | general-usage, history, context-management, autorun-playbooks, git-worktrees, group-chat, remote-access, slash-commands, speckit-commands, configuration | Feature documentation                        |
| **Providers & CLI** | provider-notes, cli                                                                                                                                      | Provider configuration and command line docs |
| **Reference**       | achievements, keyboard-shortcuts, troubleshooting                                                                                                        | Quick reference guides                       |

### Adding a New Documentation Page

1. **Create the markdown file** in `docs/`:

   ```markdown
   ---
   title: My Feature
   description: A brief description for SEO and navigation.
   icon: star
   ---

   Content goes here...
   ```

2. **Add to navigation** in `docs/docs.json`:

   ```json
   {
   	"group": "Usage",
   	"pages": ["existing-page", "my-feature"]
   }
   ```

3. **Reference from other pages** using relative links:
   ```markdown
   See [My Feature](./my-feature) for details.
   ```

### Frontmatter Fields

Every documentation page needs YAML frontmatter:

| Field         | Required | Description                                                                        |
| ------------- | -------- | ---------------------------------------------------------------------------------- |
| `title`       | Yes      | Page title (appears in navigation and browser tab)                                 |
| `description` | Yes      | Brief description for SEO and page previews                                        |
| `icon`        | No       | [Mintlify icon](https://mintlify.com/docs/content/components/icons) for navigation |

### Screenshots

All screenshots are stored in `docs/screenshots/` and referenced with relative paths.

**Adding a new screenshot:**

1. **Capture the screenshot** using Maestro's demo mode for clean, consistent visuals:

   ```bash
   rm -rf /tmp/maestro-demo && npm run dev:demo
   ```

2. **Save as PNG** in `docs/screenshots/` with a descriptive kebab-case name:

   ```
   docs/screenshots/my-feature-overview.png
   docs/screenshots/my-feature-settings.png
   ```

3. **Reference in markdown** using relative paths:
   ```markdown
   ![My Feature](./screenshots/my-feature-overview.png)
   ```

**Screenshot guidelines:**

- Use **PNG format** for UI screenshots (better quality for text)
- Capture at **standard resolution** (avoid Retina 2x for smaller file sizes, or use 2x for crisp details)
- Use a **consistent theme** (Pedurple is used in most existing screenshots)
- **Crop to relevant area** - don't include unnecessary whitespace or system UI
- Keep file sizes reasonable (compress if over 1MB)

### Assets

Static assets like logos and icons live in `docs/assets/`:

| File                    | Usage                                   |
| ----------------------- | --------------------------------------- |
| `icon.png`              | Main logo (used in light and dark mode) |
| `icon.ico`              | Favicon                                 |
| `made-with-maestro.svg` | Badge for README                        |
| `maestro-app-icon.png`  | High-res app icon                       |

Reference assets with `/assets/` paths in `docs.json` configuration.

### Mintlify Features

Documentation supports Mintlify components:

```markdown
<Note>
This is an informational note.
</Note>

<Warning>
This is a warning message.
</Warning>

<Tip>
This is a helpful tip.
</Tip>
```

**Embed videos:**

```markdown
<iframe width="560" height="315"
  src="https://www.youtube.com/embed/VIDEO_ID"
  title="Video Title"
  frameborder="0"
  allowfullscreen>
</iframe>
```

**Tables, code blocks, and standard markdown** all work as expected.

### Local Preview

Mintlify provides a CLI for local preview. Install and run:

```bash
npm i -g mintlify
cd docs
mintlify dev
```

This starts a local server at `http://localhost:3000` with hot reload.

### MCP Server

Maestro provides a hosted MCP (Model Context Protocol) server that allows AI applications to search the documentation:

**Server URL:** `https://docs.runmaestro.ai/mcp`

**Available Tools:**

- `SearchMaestro` - Search the Maestro knowledge base for documentation, code examples, and guides

To connect from Claude Desktop or Claude Code, add to your MCP configuration:

```json
{
	"mcpServers": {
		"maestro": {
			"url": "https://docs.runmaestro.ai/mcp"
		}
	}
}
```

See [MCP Server documentation](https://docs.runmaestro.ai/mcp-server) for full details.

### Deployment

Documentation is automatically deployed when changes to `docs/` are pushed to `main`. Mintlify handles the build and hosting.

## Questions?

Open a GitHub Discussion or create an Issue.
