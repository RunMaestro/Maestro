# Architecture Guide

Deep technical documentation for Maestro's architecture and design patterns. For quick reference, see [CLAUDE.md](CLAUDE.md). For development setup, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Table of Contents

- [Dual-Process Architecture](#dual-process-architecture)
- [IPC Security Model](#ipc-security-model)
- [Process Manager](#process-manager)
- [Layer Stack System](#layer-stack-system)
- [Custom Hooks](#custom-hooks)
- [Services Layer](#services-layer)
- [Custom AI Commands](#custom-ai-commands)
- [Theme System](#theme-system)
- [Settings Persistence](#settings-persistence)
- [Claude Provider Sessions API](#claude-provider-sessions-api)
- [Auto Run System](#auto-run-system)
- [Achievement System](#achievement-system)
- [AI Tab System](#ai-tab-system)
- [File Preview Tab System](#file-preview-tab-system)
- [Terminal Tab System](#terminal-tab-system)
- [Execution Queue](#execution-queue)
- [Navigation History](#navigation-history)
- [Group Chat System](#group-chat-system)
- [Web/Mobile Interface](#webmobile-interface)
- [CLI Tool](#cli-tool)
- [Shared Module](#shared-module)
- [Remote Access & Tunnels](#remote-access--tunnels)
- [Error Handling Patterns](#error-handling-patterns)

---

## Architecture

Maestro organizes work into **Agents** (workspaces), each with a **CLI Terminal** and multiple **AI Tabs**. Each tab can be connected to a **Provider Session** - either newly created or resumed from the session pool.

```mermaid
graph LR
    subgraph Maestro["Maestro App"]
        subgraph ProjectA["Agent A (workspace)"]
            TermA[CLI Terminal]
            subgraph TabsA["Agent Tabs"]
                Tab1A[Tab 1]
                Tab2A[Tab 2]
            end
        end
        subgraph ProjectB["Agent B (workspace)"]
            TermB[CLI Terminal]
            subgraph TabsB["Agent Tabs"]
                Tab1B[Tab 1]
                Tab2B[Tab 2]
            end
        end
    end

    subgraph SessionPool["Provider Session Pool"]
        direction TB
        S1["Session α"]
        S2["Session β"]
        S3["Session γ"]
        S4["Session δ"]
        S5["..."]
    end

    Tab1A -.->|"resume"| S1
    Tab2A -.->|"resume"| S2
    Tab1B -.->|"resume"| S3
    Tab2B -.->|"new"| S4

    style Maestro fill:#9b8cd6,stroke:#6b5b95
    style ProjectA fill:#87ceeb,stroke:#4682b4
    style ProjectB fill:#87ceeb,stroke:#4682b4
    style TermA fill:#90ee90,stroke:#228b22
    style TermB fill:#90ee90,stroke:#228b22
    style TabsA fill:#ffe4a0,stroke:#daa520
    style TabsB fill:#ffe4a0,stroke:#daa520
    style SessionPool fill:#ffb6c1,stroke:#dc143c
```

## Dual-Process Architecture

Maestro uses Electron's main/renderer split with strict context isolation.

### Main Process (`src/main/`)

Node.js backend with full system access:

| File                      | Purpose                                                       |
| ------------------------- | ------------------------------------------------------------- |
| `index.ts`                | App entry, IPC handlers, window management                    |
| `process-manager.ts`      | PTY and child process spawning                                |
| `web-server.ts`           | Fastify HTTP/WebSocket server for mobile remote control       |
| `agent-detector.ts`       | Auto-detect CLI tools via PATH                                |
| `preload.ts`              | Secure IPC bridge via contextBridge                           |
| `tunnel-manager.ts`       | Cloudflare tunnel management for secure remote access         |
| `themes.ts`               | Theme definitions for web interface (mirrors renderer themes) |
| `utils/execFile.ts`       | Safe command execution utility                                |
| `utils/logger.ts`         | System logging with levels                                    |
| `utils/shellDetector.ts`  | Detect available shells                                       |
| `utils/terminalFilter.ts` | Strip terminal control sequences                              |
| `utils/cliDetection.ts`   | CLI tool detection (cloudflared, gh)                          |
| `utils/networkUtils.ts`   | Network utilities for local IP detection                      |

### Renderer Process (`src/renderer/`)

React frontend with no direct Node.js access:

| Directory     | Purpose                                                           |
| ------------- | ----------------------------------------------------------------- |
| `components/` | React UI components                                               |
| `hooks/`      | Custom React hooks (15 hooks - see [Custom Hooks](#custom-hooks)) |
| `services/`   | IPC wrappers (git.ts, process.ts)                                 |
| `contexts/`   | React contexts (LayerStackContext, ToastContext)                  |
| `constants/`  | Themes, shortcuts, modal priorities                               |
| `types/`      | TypeScript definitions                                            |
| `utils/`      | Frontend utilities                                                |

### Agent Model (Session Interface)

Each agent runs **two processes simultaneously**:

```typescript
interface Session {
	id: string; // Unique identifier
	aiPid: number; // AI agent process (suffixed -ai)
	terminalPid: number; // Terminal process (suffixed -terminal)
	inputMode: 'ai' | 'terminal'; // Which process receives input
	// ... other fields
}
```

This enables seamless switching between AI and terminal modes without process restarts.

---

## IPC Security Model

All renderer-to-main communication uses the preload script:

- **Context isolation**: Enabled (renderer has no Node.js access)
- **Node integration**: Disabled (no `require()` in renderer)
- **Preload script**: Exposes minimal API via `contextBridge.exposeInMainWorld('maestro', ...)`

### The `window.maestro` API

```typescript
window.maestro = {
  // Core persistence
  settings: { get, set, getAll },
  sessions: { getAll, setAll },
  groups: { getAll, setAll },
  history: { getAll, setAll },  // Command history persistence

  // Process management
  process: { spawn, write, interrupt, kill, resize, runCommand, onData, onExit, onSessionId, onStderr, onCommandExit, onUsage },

  // Git operations (expanded)
  git: {
    status, diff, isRepo, numstat,
    branches, tags, branch, log, show, showFile,
    // Worktree operations
    worktreeInfo, worktreeSetup, worktreeCheckout, getRepoRoot,
    // PR creation
    createPR, getDefaultBranch, checkGhCli
  },

  // File system
  fs: { readDir, readFile },
  parquet: { open, query, export, close },  // windowed reads; bytes never cross IPC

  // Agent management
  agents: { detect, get, getConfig, setConfig, getConfigValue, setConfigValue },

  // Claude Code integration
  claude: { listSessions, readSessionMessages, searchSessions, getGlobalStats, onGlobalStatsUpdate },

  // UI utilities
  dialog: { selectFolder },
  fonts: { detect },
  shells: { detect },
  shell: { openExternal },
  devtools: { open, close, toggle },

  // Logging
  logger: { log, getLogs, clearLogs, setLogLevel, getLogLevel, setMaxLogBuffer, getMaxLogBuffer },

  // Web/remote interface
  webserver: { getUrl, getClientCount },
  web: { broadcastUserInput, broadcastAutoRunState, broadcastTabChange },
  live: { setSessionLive, getSessionLive },
  tunnel: { start, stop, getStatus, onStatusChange },

  // Auto Run
  autorun: { listDocs, readDoc, writeDoc, saveImage, deleteImage, listImages },
  playbooks: { list, create, update, delete },

  // Attachments & temp files
  attachments: { save, list, delete, clear },
  tempfile: { write, read, delete },

  // Activity & notifications
  cli: { trackActivity, getActivity },
  notification: { show, speak },
}
```

---

## Process Manager

The `ProcessManager` class (`src/main/process-manager/ProcessManager.ts`) handles two process types:

### PTY Processes (via `node-pty`)

Used for terminal sessions with full shell emulation:

- `toolType: 'terminal'`
- Supports resize, ANSI escape codes, interactive shell
- Spawned with shell (zsh, bash, fish, etc.)

### Child Processes (via `child_process.spawn`)

Used for AI assistants:

- All non-terminal tool types
- Direct stdin/stdout/stderr capture
- **Security**: Uses `spawn()` with `shell: false`

### Batch Mode (Claude Code)

Claude Code runs in batch mode with `--print --output-format json`:

- Prompt passed as CLI argument
- Process exits after response
- JSON response parsed for result and usage stats

### Stream-JSON Mode (with images)

When images are attached:

- Uses `--input-format stream-json --output-format stream-json`
- Message sent via stdin as JSONL
- Supports multimodal input

### Process Events

```typescript
processManager.on('data', (sessionId, data) => { ... });
processManager.on('exit', (sessionId, code) => { ... });
processManager.on('usage', (sessionId, usageStats) => { ... });
processManager.on('session-id', (sessionId, agentSessionId) => { ... });
processManager.on('stderr', (sessionId, data) => { ... });
processManager.on('command-exit', (sessionId, code) => { ... });
```

---

## Layer Stack System

Centralized modal/overlay management with predictable Escape key handling.

### Problem Solved

- Previously had 9+ scattered Escape handlers
- Brittle modal detection with massive boolean checks
- Inconsistent focus management

### Architecture

| File                             | Purpose                               |
| -------------------------------- | ------------------------------------- |
| `hooks/useLayerStack.ts`         | Core layer management hook            |
| `contexts/LayerStackContext.tsx` | Global Escape handler (capture phase) |
| `constants/modalPriorities.ts`   | Priority values for all modals        |
| `types/layer.ts`                 | Layer type definitions                |

### Modal Priority Hierarchy

```typescript
const MODAL_PRIORITIES = {
	STANDING_OVATION: 1100, // Achievement celebration overlay
	CONFIRM: 1000, // Highest - confirmation dialogs
	PLAYBOOK_DELETE_CONFIRM: 950,
	PLAYBOOK_NAME: 940,
	RENAME_INSTANCE: 900,
	RENAME_TAB: 880,
	RENAME_GROUP: 850,
	CREATE_GROUP: 800,
	NEW_INSTANCE: 750,
	AGENT_PROMPT_COMPOSER: 730,
	PROMPT_COMPOSER: 710,
	QUICK_ACTION: 700, // Command palette (Cmd+K)
	TAB_SWITCHER: 690,
	AGENT_SESSIONS: 680,
	EXECUTION_QUEUE_BROWSER: 670,
	BATCH_RUNNER: 660,
	SHORTCUTS_HELP: 650,
	HISTORY_HELP: 640,
	AUTORUNNER_HELP: 630,
	HISTORY_DETAIL: 620,
	ABOUT: 600,
	PROCESS_MONITOR: 550,
	LOG_VIEWER: 500,
	SETTINGS: 450,
	GIT_DIFF: 200,
	GIT_LOG: 190,
	LIGHTBOX: 150,
	FILE_PREVIEW: 100,
	SLASH_AUTOCOMPLETE: 50,
	TEMPLATE_AUTOCOMPLETE: 40,
	FILE_TREE_FILTER: 30, // Lowest
};
```

### Registering a Modal

```typescript
import { useLayerStack } from '../contexts/LayerStackContext';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';

const { registerLayer, unregisterLayer, updateLayerHandler } = useLayerStack();
const layerIdRef = useRef<string>();

// Use ref to avoid re-registration when callback identity changes
const onCloseRef = useRef(onClose);
onCloseRef.current = onClose;

useEffect(() => {
	if (modalOpen) {
		const id = registerLayer({
			type: 'modal',
			priority: MODAL_PRIORITIES.YOUR_MODAL,
			blocksLowerLayers: true,
			capturesFocus: true,
			focusTrap: 'strict', // 'strict' | 'lenient' | 'none'
			ariaLabel: 'Your Modal Name',
			onEscape: () => onCloseRef.current(),
		});
		layerIdRef.current = id;
		return () => unregisterLayer(id);
	}
}, [modalOpen, registerLayer, unregisterLayer]); // onClose NOT in deps
```

### Layer Types

```typescript
type ModalLayer = {
	type: 'modal';
	priority: number;
	blocksLowerLayers: boolean;
	capturesFocus: boolean;
	focusTrap: 'strict' | 'lenient' | 'none';
	ariaLabel?: string;
	onEscape: () => void;
	onBeforeClose?: () => Promise<boolean>;
	isDirty?: boolean;
	parentModalId?: string;
};

type OverlayLayer = {
	type: 'overlay';
	priority: number;
	blocksLowerLayers: boolean;
	capturesFocus: boolean;
	focusTrap: 'strict' | 'lenient' | 'none';
	ariaLabel?: string;
	onEscape: () => void;
	allowClickOutside: boolean;
};
```

### Internal Search Layers

Components like FilePreview handle internal search in their onEscape:

```typescript
onEscape: () => {
	if (searchOpen) {
		setSearchOpen(false); // First Escape closes search
	} else {
		closePreview(); // Second Escape closes preview
	}
};
```

---

## Custom Hooks

Maestro uses 15 custom hooks for state management and functionality.

### Core Hooks

#### useSettings (`src/renderer/hooks/settings/useSettings.ts`)

Manages all application settings with automatic persistence.

**What it manages:**

- LLM settings (provider, model, API key)
- Agent settings (default agent, custom agent paths)
- Shell settings (default shell)
- Font settings (family, size, custom fonts)
- UI settings (theme, enter-to-send modes, panel widths, markdown mode)
- Terminal settings (width)
- Logging settings (level, buffer size)
- Output settings (max lines)
- Keyboard shortcuts
- Custom AI commands

#### Agent and group CRUD (`src/renderer/hooks/session/useSessionCrud.ts`, `src/renderer/hooks/session/useGroupManagement.ts`)

Manages agents and groups with CRUD operations.

**Key methods:**

- `createNewSession(agentId, workingDir, name)` - Creates new agent with dual processes
- `deleteSession(id, showConfirmation)` - Delete agent with confirmation
- `toggleInputMode()` - Switch between AI and terminal mode
- `updateScratchPad(content)` - Update session scratchpad
- `createNewGroup(name, emoji, moveSession, activeSessionId)`
- Drag and drop handlers

#### useFileTreeManagement (`src/renderer/hooks/git/useFileTreeManagement.ts`)

Manages file tree refresh/filter state and git-related file metadata.

**Key methods:**

- `refreshFileTree(sessionId)` - Reload directory tree and return change stats
- `refreshGitFileState(sessionId)` - Refresh tree + git repo metadata
- `cancelFileTreeLoad(sessionId)` - Abort the in-flight tree load (halts further readDir round-trips on an SSH tree; a local tree is walked in one main-process call, so cancelling only discards the result)
- `filteredFileTree` - Derived tree based on filter string

#### useBatchProcessor (`src/renderer/hooks/batch/useBatchProcessor.ts`)

Manages Auto Run batch execution logic.

**Key methods:**

- `startBatchRun(config)` - Start batch document processing
- `stopBatchRun()` - Stop current batch run
- `pauseBatchRun()` / `resumeBatchRun()` - Pause/resume execution

### UI Management Hooks

#### useLayerStack (`src/renderer/hooks/ui/useLayerStack.ts`)

Core layer management for modals and overlays.

**Key methods:**

- `registerLayer(config)` - Register a modal/overlay
- `unregisterLayer(id)` - Remove a layer
- `updateLayerHandler(id, handler)` - Update escape handler

#### useNavigationHistory (`src/renderer/hooks/session/useNavigationHistory.ts`)

Back/forward navigation through sessions and tabs. See [Navigation History](#navigation-history).

### Input & Autocomplete Hooks

#### useAtMentionCompletion (`src/renderer/hooks/input/useAtMentionCompletion.ts`)

Handles @-mention autocomplete for file references in prompts.

#### useTabCompletion (`src/renderer/hooks/input/useTabCompletion.ts`)

Tab completion utilities for terminal-style input.

#### useTemplateAutocompleteEngine (`src/renderer/hooks/input/useTemplateAutocompleteEngine.ts`)

Template variable autocomplete (e.g., `{{date}}`, `{{time}}`), minus the text surface. Owns when the popup opens, what the query is, which key does what, and what text replaces what.

Two editors offer this popup and share nothing at the DOM level, so each supplies a small `TemplateAutocompleteTarget` binding over the one state machine:

- `useTemplateAutocomplete` (`hooks/input/useTemplateAutocomplete.ts`) - plain `<textarea>` (the command panels, the prompt composers). Locates the caret with a mirror div, since a textarea exposes no per-character boxes.
- `useEditorTemplateAutocomplete` (`hooks/input/useEditorTemplateAutocomplete.ts`) - the CodeMirror `MarkdownEditor` (Maestro Prompts, Auto Run). Reads the caret from the view and claims Up/Down/Enter/Escape by returning `true` from the editor's `onKeyDown`.

Do not hand-roll a second `{{` detector for a new editor; write a target for it (three methods, all about caret positions).

### Feature Hooks

#### useAchievements (`src/renderer/hooks/batch/useAchievements.ts`)

Achievement/badge system for Auto Run usage. See [Achievement System](#achievement-system).

#### useActivityTracker (`src/renderer/hooks/session/useActivityTracker.ts`)

User activity tracking for agent idle detection and status.

#### useMobileLandscape (`src/renderer/hooks/remote/useMobileLandscape.ts`)

Mobile landscape orientation detection for responsive layouts.

---

## Services Layer

Services provide clean wrappers around IPC calls.

### Git Service (`src/renderer/services/git.ts`)

```typescript
import { gitService } from '../services/git';

const isRepo = await gitService.isRepo(cwd);
const status = await gitService.getStatus(cwd);
// Returns: { files: [{ path: string, status: string }] }

const diff = await gitService.getDiff(cwd, ['file1.ts']);
// Returns: { diff: string }

const numstat = await gitService.getNumstat(cwd);
// Returns: { files: [{ path, additions, deletions }] }
```

### Process Service (`src/renderer/services/process.ts`)

```typescript
import { processService } from '../services/process';

await processService.spawn(config);
await processService.write(sessionId, 'input\n');
await processService.interrupt(sessionId);  // SIGINT/Ctrl+C
await processService.kill(sessionId);
await processService.resize(sessionId, cols, rows);

const unsubscribe = processService.onData((sessionId, data) => { ... });
```

---

## Custom AI Commands

User-defined prompt macros that expand when typed. The built-in slash commands (`/clear`, `/jump`, `/history`) have been deprecated in favor of fully customizable commands defined in Settings.

### Overview

Custom AI Commands are prompt templates that:

- Start with `/` prefix
- Expand to full prompts when selected
- Support template variables (e.g., `{{date}}`, `{{time}}`, `{{cwd}}`)
- Can be AI-only, terminal-only, or both modes

### Configuration

Commands are defined in Settings → Custom AI Commands:

```typescript
interface CustomAICommand {
	command: string; // e.g., "/review"
	description: string; // Shown in autocomplete
	prompt: string; // The expanded prompt text
	aiOnly?: boolean; // Only show in AI mode
	terminalOnly?: boolean; // Only show in terminal mode
}
```

### Template Variables

Commands support these template variables:

- `{{date}}` - Current date (YYYY-MM-DD)
- `{{time}}` - Current time (HH:MM:SS)
- `{{datetime}}` - Combined date and time
- `{{cwd}}` - Current working directory
- `{{session}}` - Session name
- `{{agent}}` - Agent type (claude-code, etc.)

### Example Commands

```typescript
// Code review command
{
  command: '/review',
  description: 'Review staged changes',
  prompt: 'Review the staged git changes and provide feedback on code quality, potential bugs, and improvements.',
  aiOnly: true
}

// Status check
{
  command: '/status',
  description: 'Project status summary',
  prompt: 'Give me a brief status of this project as of {{datetime}}. What files have been modified recently?',
  aiOnly: true
}
```

### Claude Code CLI Commands

Maestro also fetches slash commands from Claude Code CLI when available, making Claude Code's built-in commands accessible through the same autocomplete interface.

---

## Theme System

Themes defined in `src/renderer/constants/themes.ts`.

### Theme Structure

```typescript
interface Theme {
	id: ThemeId;
	name: string;
	mode: 'light' | 'dark' | 'vibe';
	colors: {
		bgMain: string; // Main content background
		bgSidebar: string; // Sidebar background
		bgActivity: string; // Accent background
		border: string; // Border colors
		textMain: string; // Primary text
		textDim: string; // Secondary text
		accent: string; // Accent color
		accentDim: string; // Dimmed accent
		accentText: string; // Accent text color
		accentForeground: string; // Text ON accent backgrounds (contrast)
		success: string; // Success state (green)
		warning: string; // Warning state (yellow)
		error: string; // Error state (red)
	};
}
```

### Available Themes

**Dark themes:** Dracula, Monokai, Nord, Tokyo Night, Catppuccin Mocha, Gruvbox Dark

**Light themes:** GitHub, Solarized, One Light, Gruvbox Light, Catppuccin Latte, Ayu Light

### Usage

Use inline styles for theme colors:

```typescript
style={{ color: theme.colors.textMain }}  // Correct
```

Use Tailwind for layout:

```typescript
className = 'flex items-center gap-2'; // Correct
```

---

## Settings Persistence

Settings stored via `electron-store`:

**Locations:**

- **macOS**: `~/Library/Application Support/maestro/`
- **Windows**: `%APPDATA%/maestro/`
- **Linux**: `~/.config/maestro/`

**Files:**

- `maestro-settings.json` - User preferences
- `maestro-sessions.json` - Agent persistence
- `maestro-groups.json` - Agent groups
- `maestro-agent-configs.json` - Per-agent configuration

### Adding New Settings

1. Add state in `useSettings.ts`:

```typescript
const [mySetting, setMySettingState] = useState<MyType>(defaultValue);
```

2. Create wrapper function:

```typescript
const setMySetting = (value: MyType) => {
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

---

## Claude Provider Sessions API

Browse and resume Claude Code provider sessions from `~/.claude/projects/`.

### Path Encoding

Claude Code encodes project paths by replacing `/` with `-`:

- `/Users/pedram/Projects/Maestro` → `-Users-pedram-Projects-Maestro`

### IPC Handlers

```typescript
// List sessions for a project
const sessions = await window.maestro.claude.listSessions(projectPath);
// Returns: [{ sessionId, projectPath, timestamp, modifiedAt, firstMessage, messageCount, sizeBytes }]

// Read messages with pagination
const { messages, total, hasMore } = await window.maestro.claude.readSessionMessages(
	projectPath,
	sessionId,
	{ offset: 0, limit: 20 }
);

// Search sessions
const results = await window.maestro.claude.searchSessions(
	projectPath,
	'query',
	'all' // 'title' | 'user' | 'assistant' | 'all'
);

// Get global stats across all Claude projects (with streaming updates)
const stats = await window.maestro.claude.getGlobalStats();
// Returns: { totalSessions, totalMessages, totalInputTokens, totalOutputTokens,
//            totalCacheReadTokens, totalCacheCreationTokens, totalCostUsd, totalSizeBytes }

// Subscribe to streaming updates during stats calculation
const unsubscribe = window.maestro.claude.onGlobalStatsUpdate((stats) => {
	console.log(`Progress: ${stats.totalSessions} sessions, $${stats.totalCostUsd.toFixed(2)}`);
	if (stats.isComplete) console.log('Stats calculation complete');
});
// Call unsubscribe() to stop listening
```

### UI Access

- Shortcut: `Cmd+Shift+L`
- Quick Actions: `Cmd+K` → "View Agent Sessions"
- Button in main panel header

---

## Auto Run System

File-based document runner for automating multi-step tasks. Users configure a folder of markdown documents containing checkbox tasks that are processed sequentially by AI agents.

### Component Architecture

| Component                        | Purpose                                                     |
| -------------------------------- | ----------------------------------------------------------- |
| `AutoRun.tsx`                    | Main panel showing current document with edit/preview modes |
| `AutoRunSetupModal.tsx`          | First-time setup for selecting the Runner Docs folder       |
| `AutoRunDocumentSelector.tsx`    | Dropdown for switching between markdown documents           |
| `BatchRunnerModal.tsx`           | Configuration modal for running multiple Auto Run documents |
| `PlaybookNameModal.tsx`          | Modal for naming saved playbook configurations              |
| `PlaybookDeleteConfirmModal.tsx` | Confirmation modal for playbook deletion                    |
| `useBatchProcessor.ts`           | Hook managing batch execution logic                         |

### Data Types

```typescript
// Document entry in the batch run queue (supports duplicates)
interface BatchDocumentEntry {
	id: string; // Unique ID for drag-drop and duplicates
	filename: string; // Document filename (without .md)
	resetOnCompletion: boolean; // Uncheck all boxes when done
	isDuplicate: boolean; // True if this is a duplicate entry
}

// Git worktree configuration for parallel work
interface WorktreeConfig {
	enabled: boolean; // Whether to use a worktree
	path: string; // Absolute path for the worktree
	branchName: string; // Branch name to use/create
	createPROnCompletion: boolean; // Create PR when Auto Run finishes
}

// Configuration for starting a batch run
interface BatchRunConfig {
	documents: BatchDocumentEntry[]; // Ordered list of docs to run
	prompt: string; // Agent prompt template
	loopEnabled: boolean; // Loop back to first doc when done
	worktree?: WorktreeConfig; // Optional worktree configuration
}

// Runtime batch processing state
interface BatchRunState {
	isRunning: boolean;
	isStopping: boolean;
	documents: string[]; // Document filenames in order
	currentDocumentIndex: number; // Which document we're on (0-based)
	currentDocTasksTotal: number;
	currentDocTasksCompleted: number;
	totalTasksAcrossAllDocs: number;
	completedTasksAcrossAllDocs: number;
	loopEnabled: boolean;
	loopIteration: number; // How many times we've looped
	folderPath: string;
	worktreeActive: boolean;
	worktreePath?: string;
	worktreeBranch?: string;
}

// Saved playbook configuration
interface Playbook {
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	documents: PlaybookDocumentEntry[];
	loopEnabled: boolean;
	prompt: string;
	worktreeSettings?: {
		branchNameTemplate: string;
		createPROnCompletion: boolean;
	};
}
```

### Session Fields

Auto Run state is stored per-agent:

```typescript
// In Session interface
autoRunFolderPath?: string;      // Persisted folder path for Runner Docs
autoRunSelectedFile?: string;     // Currently selected markdown filename
autoRunMode?: 'edit' | 'preview'; // Current editing mode
autoRunEditScrollPos?: number;    // Scroll position in edit mode
autoRunPreviewScrollPos?: number; // Scroll position in preview mode
autoRunCursorPosition?: number;   // Cursor position in edit mode
batchRunnerPrompt?: string;       // Custom batch runner prompt
batchRunnerPromptModifiedAt?: number;
```

### IPC Handlers

```typescript
// List markdown files in a directory
'autorun:listDocs': (folderPath: string) => Promise<{ success, files, error? }>

// Read a markdown document
'autorun:readDoc': (folderPath: string, filename: string) => Promise<{ success, content, error? }>

// Write a markdown document
'autorun:writeDoc': (folderPath: string, filename: string, content: string) => Promise<{ success, error? }>

// Save image to folder
'autorun:saveImage': (folderPath: string, docName: string, base64Data: string, extension: string) =>
  Promise<{ success, relativePath, error? }>

// Delete image
'autorun:deleteImage': (folderPath: string, relativePath: string) => Promise<{ success, error? }>

// List images for a document
'autorun:listImages': (folderPath: string, docName: string) => Promise<{ success, images, error? }>

// Playbook CRUD operations
'playbooks:list': (sessionId: string) => Promise<{ success, playbooks, error? }>
'playbooks:create': (sessionId: string, playbook) => Promise<{ success, playbook, error? }>
'playbooks:update': (sessionId: string, playbookId: string, updates) => Promise<{ success, playbook, error? }>
'playbooks:delete': (sessionId: string, playbookId: string) => Promise<{ success, error? }>
```

### Git Worktree Integration

When worktree is enabled, Auto Run operates in an isolated directory:

```typescript
// Check if worktree exists and get branch info
'git:worktreeInfo': (worktreePath: string) => Promise<{
  success: boolean;
  exists: boolean;
  isWorktree: boolean;
  currentBranch?: string;
  repoRoot?: string;
}>

// Create or reuse a worktree
'git:worktreeSetup': (mainRepoCwd: string, worktreePath: string, branchName: string) => Promise<{
  success: boolean;
  created: boolean;
  currentBranch: string;
  branchMismatch: boolean;
}>

// Checkout a branch in a worktree
'git:worktreeCheckout': (worktreePath: string, branchName: string, createIfMissing: boolean) => Promise<{
  success: boolean;
  hasUncommittedChanges: boolean;
}>

// Create PR from worktree branch
'git:createPR': (worktreePath: string, baseBranch: string, title: string, body: string) => Promise<{
  success: boolean;
  prUrl?: string;
}>
```

### Execution Flow

1. **Setup**: User selects Runner Docs folder via `AutoRunSetupModal`
2. **Document Selection**: Documents appear in `AutoRunDocumentSelector` dropdown
3. **Editing**: `AutoRun` component provides edit/preview modes with auto-save (5s debounce)
4. **Batch Configuration**: `BatchRunnerModal` allows ordering documents, enabling loop/reset, configuring worktree
5. **Playbooks**: Save/load configurations for repeated batch runs
6. **Execution**: `useBatchProcessor` hook processes documents sequentially
7. **Progress**: RightPanel shows document and task-level progress

### Write Queue Integration

Without worktree mode, Auto Run tasks queue through the existing execution queue:

- Auto Run tasks are marked as write operations (`readOnlyMode: false`)
- Manual write messages queue behind Auto Run (sequential)
- Read-only operations from other tabs can run in parallel

With worktree mode:

- Auto Run operates in a separate directory
- No queue conflicts with main workspace
- True parallelization enabled

---

## Achievement System

Gamification system that rewards Auto Run usage with conductor-themed badges.

### Components

| Component                    | Purpose                                      |
| ---------------------------- | -------------------------------------------- |
| `conductorBadges.ts`         | Badge definitions and progression levels     |
| `useAchievements.ts`         | Achievement tracking and unlock logic        |
| `AchievementCard.tsx`        | Individual badge display component           |
| `StandingOvationOverlay.tsx` | Celebration overlay with confetti animations |

### Badge Progression

15 conductor levels based on cumulative Auto Run time:

| Level | Badge                   | Time Required |
| ----- | ----------------------- | ------------- |
| 1     | Apprentice Conductor    | 1 minute      |
| 2     | Junior Conductor        | 5 minutes     |
| 3     | Assistant Conductor     | 15 minutes    |
| 4     | Associate Conductor     | 30 minutes    |
| 5     | Conductor               | 1 hour        |
| 6     | Senior Conductor        | 2 hours       |
| 7     | Principal Conductor     | 4 hours       |
| 8     | Master Conductor        | 8 hours       |
| 9     | Chief Conductor         | 16 hours      |
| 10    | Distinguished Conductor | 24 hours      |
| 11    | Elite Conductor         | 48 hours      |
| 12    | Virtuoso Conductor      | 72 hours      |
| 13    | Legendary Conductor     | 100 hours     |
| 14    | Mythic Conductor        | 150 hours     |
| 15    | Transcendent Maestro    | 200 hours     |

### Standing Ovation

When a new badge is unlocked:

1. `StandingOvationOverlay` displays with confetti animation
2. Badge details shown with celebration message
3. Share functionality available
4. Acknowledgment persisted to prevent re-showing

---

## AI Tab System

Multi-tab support within each agent, allowing parallel conversations with separate provider sessions.

### Features

- **Multiple tabs per agent**: Each tab maintains its own provider session ID
- **Tab management**: Create, close, rename, star tabs
- **Read-only mode**: Per-tab toggle to prevent accidental input
- **Save-to-history toggle**: Per-tab control over history persistence
- **Tab switcher modal**: Quick navigation via `Alt+Cmd+T`
- **Unread filtering**: Filter to show only tabs with unread messages

### Tab Interface

```typescript
interface AITab {
	id: string;
	name: string;
	agentSessionId?: string; // Separate provider session per tab
	aiLogs: LogEntry[]; // Tab-specific conversation history
	isStarred: boolean;
	readOnlyMode: boolean;
	saveToHistory: boolean;
	unreadCount: number;
	createdAt: number;
}
```

### Session Fields

```typescript
// In Session interface
aiTabs: AITab[];              // Array of AI tabs
activeAITabId: string;        // Currently active tab ID
```

### Shortcuts

| Shortcut      | Action            |
| ------------- | ----------------- |
| `Cmd+T`       | New tab           |
| `Cmd+W`       | Close current tab |
| `Alt+Cmd+T`   | Open tab switcher |
| `Cmd+Shift+]` | Next tab          |
| `Cmd+Shift+[` | Previous tab      |

---

## File Preview Tab System

In-tab file viewing that integrates file previews alongside AI conversation tabs. Files open as separate tabs within the tab bar, maintaining their own state and scroll positions.

### Features

- **Unified tab bar**: File tabs appear alongside AI tabs with consistent styling
- **Deduplication**: Same file opened twice within a session activates existing tab
- **Multi-session support**: Same file can be open in multiple sessions simultaneously
- **State persistence**: Scroll position, search query, and edit mode preserved across restarts
- **SSH remote files**: Supports viewing files from remote SSH hosts with loading states
- **Extension badges**: Color-coded file extension badges with theme-aware and colorblind-safe palettes
- **Overlay menu**: Right-click or hover menu for file operations (copy path, reveal in finder, etc.)

### File Tab Interface

```typescript
interface FilePreviewTab {
	id: string; // Unique tab ID (UUID)
	path: string; // Full file path
	name: string; // Filename without extension (tab display name)
	extension: string; // File extension with dot (e.g., '.md', '.ts')
	content: string; // File content, OR a handoff sentinel - see below
	scrollTop: number; // Preserved scroll position
	searchQuery: string; // Preserved search query
	editMode: boolean; // Whether tab was in edit mode
	editContent?: string; // Unsaved edit content (if pending changes)
	createdAt: number; // Timestamp for ordering
	lastModified: number; // File modification time (for refresh detection)
	sshRemoteId?: string; // SSH remote ID for remote files
	isLoading?: boolean; // True while content is being fetched
}
```

**`content` is not always content.** Some formats are too large, too binary, or too random-access to cross IPC as a string, so `fs:readFile` short-circuits them to a short sentinel and the viewer fetches the real bytes another way:

| Format         | What `content` holds            | Who reads the file                                    |
| -------------- | ------------------------------- | ----------------------------------------------------- |
| Text, code, md | the file, as UTF-8              | the renderer                                          |
| Images         | a `data:` URL                   | the renderer                                          |
| Audio / video  | a `maestro-media://` stream URL | Chromium, via range requests over the custom protocol |
| Parquet        | a `maestro-parquet://` marker   | the main process, over the `parquet:*` IPC surface    |

Anything that inspects `content` must therefore test what kind of tab it is first. `isParquetPreviewMarker()` (`src/shared/parquet/preview.ts`) and `isMediaStreamUrl()` (`src/shared/mediaTypes.ts`) are the checks; both are cheap prefix tests. Getting this wrong is not subtle in behaviour but is silent in review: tokenizing a marker reports "15 tokens" for a two-gigabyte table, and a text search over one reports zero matches on a file full of them.

### Unified Tab System

AI and file tabs share a unified tab order managed by `unifiedTabOrder`:

```typescript
// Reference to any tab type
type UnifiedTabRef = { type: 'ai' | 'file'; id: string };

// Discriminated union for rendering
type UnifiedTab =
	| { type: 'ai'; id: string; data: AITab }
	| { type: 'file'; id: string; data: FilePreviewTab };
```

### Session Fields

```typescript
// In Session interface
filePreviewTabs: FilePreviewTab[];   // Array of file preview tabs
activeFileTabId: string | null;      // Active file tab (null if AI tab active)
unifiedTabOrder: UnifiedTabRef[];    // Visual order of all tabs
unifiedClosedTabHistory: ClosedTabEntry[]; // Undo stack for Cmd+Shift+T
```

### Critical Invariant

**`unifiedTabOrder` is the source of truth for the TabBar.** Every tab in `aiTabs` or `filePreviewTabs` must have a corresponding `UnifiedTabRef` in `unifiedTabOrder`. Tabs missing from this array will have content that renders (via `activeTabId`/`activeFileTabId` lookups) but will be invisible in the TabBar.

When adding or activating tabs, always update `unifiedTabOrder`. Use `ensureInUnifiedTabOrder()` from `tabHelpers` when activating existing tabs defensively. See [[CLAUDE-PATTERNS.md]] section 6 for code examples.

The shared `buildUnifiedTabs(session)` function in `tabHelpers` is the canonical way to compute the tab list for rendering. It follows `unifiedTabOrder` and appends any orphaned tabs as a safety net.

### Behavior

- **Opening files**: Double-click in file explorer, click file links in AI output, or use Go to File (`Cmd+P`)
- **Tab switching**: Click tab or use `Cmd+Shift+[`/`]` to navigate
- **Tab closing**: Click X button, use `Cmd+W`, or right-click → Close
- **Restore closed**: `Cmd+Shift+T` restores recently closed tabs (both AI and file)
- **Edit mode**: Toggle edit mode in file preview; unsaved changes prompt on close

### Extension Color Mapping

File tabs display a colored badge based on file extension. Colors are theme-aware (light/dark) and support colorblind-safe palettes:

| Extensions           | Light Theme | Dark Theme   | Colorblind (Wong palette) |
| -------------------- | ----------- | ------------ | ------------------------- |
| .ts, .tsx, .js, .jsx | Blue        | Light Blue   | #0077BB                   |
| .md, .mdx, .txt      | Green       | Light Green  | #009988                   |
| .json, .yaml, .toml  | Amber       | Yellow       | #EE7733                   |
| .css, .scss, .less   | Purple      | Light Purple | #AA4499                   |
| .html, .xml, .svg    | Orange      | Light Orange | #CC3311                   |
| .py                  | Teal        | Cyan         | #33BBEE                   |
| .rs                  | Rust        | Light Rust   | #EE3377                   |
| .go                  | Cyan        | Light Cyan   | #44AA99                   |
| .sh, .bash, .zsh     | Gray        | Light Gray   | #BBBBBB                   |

### Key Files

| File                         | Purpose                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `TabBar.tsx`                 | Unified tab rendering with AI and file tabs                                                         |
| `FilePreview.tsx`            | File content viewer with edit mode; routes each format to its viewer                                |
| `ParquetViewer/`             | Parquet grid, schema rail, and filter bar (client of `src/main/parquet/`)                           |
| `MainPanel.tsx`              | Coordinates tab display and file loading                                                            |
| `tabHelpers/`                | Shared tab utilities (`buildUnifiedTabs`, `ensureInUnifiedTabOrder`, `createTab`, `closeTab`, etc.) |
| `useTabHandlers.ts`          | Tab operation hooks including `handleOpenFileTab`                                                   |
| `tabStore.ts`                | Zustand selectors for tab state (`selectUnifiedTabs`, `selectActiveTab`)                            |
| `useDebouncedPersistence.ts` | Persists file tabs across sessions                                                                  |

---

## Terminal Tab System

Persistent PTY-backed terminal tabs that integrate into the unified tab bar alongside AI and file tabs. Built on xterm.js for full terminal emulation with ANSI support.

### Features

- **Persistent PTY**: Each tab spawns a dedicated PTY via `process:spawnTerminalTab` IPC - the shell stays alive between tab switches
- **xterm.js rendering**: Full terminal emulation via `XTerminal.tsx` (wraps `@xterm/xterm`); raw PTY data passes through unchanged
- **Multi-tab**: Multiple independent shells per agent; tabs are closable and renameable
- **State persistence**: `terminalTabs` array saved with the session; PTYs are re-spawned on restore
- **Spawn failure UX**: `state === 'exited' && pid === 0` shows an error overlay with a Retry button
- **Exit message**: PTY exit writes a yellow ANSI banner and new-terminal hint to the xterm buffer
- **Font-swap hazard (no mitigation in `XTerminal` today)**: xterm measures its cell size ONCE, inside `term.open()`. The terminal fonts load from Google Fonts with `display=swap` (`src/renderer/index.html`), so a face that arrives after that leaves every glyph drawn at its own advance inside a cell sized for the fallback, which renders as `C l a u d e   C o d e` - correct letters, stretched spacing. Terminal tabs mask it by re-fitting on every show/hide; a terminal that mounts once inside a modal has nothing that re-measures it. `XTerminal` carried a `document.fonts.ready` re-measure for this and it was removed, so a new always-mounted terminal surface has to solve it itself.
- **Fixed-pitch guarantee (`resolveTerminalFontFamily()` in `src/renderer/utils/fixedPitchFont.ts`, called by `XTerminal.tsx`)**: the terminal font inherits the interface font whenever the user has not set one of its own, so picking a proportional UI font (Avenir Next was the reported case) breaks every terminal at once. That is a different failure from the font-swap hazard above and needs a different fix, because the configured font resolves perfectly - it simply is not fixed-pitch, so the appended `monospace` fallback is never reached. Since CSS cannot be asked whether a family is monospace, `isFixedPitchStack()` MEASURES it on a canvas: a fixed-pitch face gives `W` and `i` the same advance, while Avenir Next gives them 1025 and 296. A proportional stack is replaced with `MONO_FALLBACK_STACK`; anything measurably fixed-pitch is left alone, and unmeasurable input (no canvas, jsdom) keeps the user's font rather than overriding on no evidence. The shared `withMonoFallback()` (`src/shared/fontStack.ts`) still runs first and covers the other half - a font that fails to resolve at all, where the browser would otherwise fall back to the context default (`sans-serif` on a canvas, the inherited UI font in the DOM). Do NOT add a terminal-local copy of that fallback chain; every surface degrades through the one in `fontStack.ts`.

### Terminal Tab Interface

```typescript
interface TerminalTab {
	id: string; // Unique tab ID (UUID)
	name: string; // Display name (custom or auto "Terminal N")
	shellType: string; // Shell binary (e.g., "zsh", "bash")
	cwd: string; // Working directory
	pid: number; // PTY process ID (0 = not yet spawned)
	state: 'idle' | 'running' | 'exited';
	exitCode: number | null;
	createdAt: number;
}
```

### Session Fields

```typescript
// In Session interface
terminalTabs: TerminalTab[];          // Array of terminal tabs
activeTerminalTabId: string | null;   // Active terminal tab (null if not in terminal mode)
```

### Key Files

| File                               | Purpose                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `XTerminal.tsx`                    | xterm.js wrapper; handles PTY data I/O and terminal lifecycle                  |
| `TerminalView.tsx`                 | Layout container; manages tab selection and spawn/exit state                   |
| `terminalTabHelpers.ts`            | CRUD helpers (`createTerminalTab`, `addTerminalTab`, `closeTerminalTab`, etc.) |
| `tabStore.ts`                      | Zustand selectors for terminal tab state                                       |
| `src/main/ipc/handlers/process.ts` | `process:spawnTerminalTab` IPC handler with SSH support                        |

---

## Execution Queue

Sequential message processing system that prevents race conditions when multiple operations target the same agent.

### Components

| Component                     | Purpose                          |
| ----------------------------- | -------------------------------- |
| `ExecutionQueueIndicator.tsx` | Shows queue status in tab bar    |
| `ExecutionQueueBrowser.tsx`   | Modal for viewing/managing queue |

### Queue Item Types

```typescript
interface QueuedItem {
	id: string;
	type: 'message' | 'command';
	content: string;
	tabId: string;
	readOnlyMode: boolean;
	timestamp: number;
	source: 'user' | 'autorun';
}
```

### Behavior

- **Write operations** (readOnlyMode: false) queue sequentially
- **Read-only operations** can run in parallel
- Auto Run tasks queue with regular messages
- Queue visible via indicator in tab bar
- Users can cancel pending items via queue browser
- A queued message that `@mentions` another agent (`crossAgentMention: true`) consults that agent when the item is DISPATCHED, not when it was queued (`src/renderer/services/crossAgentMentions.ts`)
- Tab labels in the indicator and browser are resolved from the LIVE tab via `resolveQueuedItemTabName()`; `QueuedItem.tabName` is only a fallback for a tab that no longer exists
- Producers other than the composer (the CLI's `dispatch --queue`, a snooze's prompt-on-return) build their item with `buildQueuedMessageItem()` / `enqueuePromptForTab()` (`src/renderer/services/queuedPrompt.ts`) so it is byte-identical to a UI-queued one. Queueing rather than spawning is also what makes a prompt safe to send in the same tick a tab was created in: the target is re-resolved at drain time

### Session Fields

```typescript
// In Session interface
executionQueue: QueuedItem[];  // Pending operations
isProcessingQueue: boolean;    // Currently processing
```

---

## Navigation History

Back/forward navigation through agents and tabs, similar to browser history.

### Implementation

`useNavigationHistory` hook maintains a stack of navigation entries:

```typescript
interface NavigationEntry {
	sessionId: string;
	tabId?: string;
	timestamp: number;
}
```

### Behavior

- Maximum 50 entries in history
- Automatic cleanup of invalid entries (deleted agents/tabs)
- Skips duplicate consecutive entries

### Shortcuts

| Shortcut      | Action           |
| ------------- | ---------------- |
| `Cmd+Shift+,` | Navigate back    |
| `Cmd+Shift+.` | Navigate forward |

---

## Group Chat System

Multi-agent coordination system where a moderator AI orchestrates conversations between multiple Maestro agents, synthesizing their responses into cohesive answers.

### Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         GROUP CHAT FLOW                                  │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                          │
│   User sends message                                                     │
│          │                                                               │
│          ▼                                                               │
│   ┌─────────────┐                                                        │
│   │  MODERATOR  │ ◄─── Receives user message + chat history              │
│   └──────┬──────┘                                                        │
│          │                                                               │
│          ▼                                                               │
│   Has @mentions? ───No───► Return directly to user                       │
│          │                                                               │
│         Yes                                                              │
│          │                                                               │
│          ▼                                                               │
│   ┌──────────────────────────────────────┐                               │
│   │      Route to mentioned agents       │                               │
│   │  @AgentA  @AgentB  @AgentC  ...      │                               │
│   └──────────────────────────────────────┘                               │
│          │         │         │                                           │
│          ▼         ▼         ▼                                           │
│   ┌─────────┐ ┌─────────┐ ┌─────────┐                                    │
│   │ Agent A │ │ Agent B │ │ Agent C │  (work in parallel)                │
│   └────┬────┘ └────┬────┘ └────┬────┘                                    │
│        │           │           │                                         │
│        └───────────┴───────────┘                                         │
│                    │                                                     │
│                    ▼                                                     │
│          All agents responded                                            │
│                    │                                                     │
│                    ▼                                                     │
│   ┌─────────────────────────────┐                                        │
│   │  MODERATOR reviews results  │ ◄─── Synthesis round                   │
│   └──────────────┬──────────────┘                                        │
│                  │                                                       │
│                  ▼                                                       │
│   Need more info? ───Yes───► @mention agents again (loop back)           │
│                  │                                                       │
│                 No                                                       │
│                  │                                                       │
│                  ▼                                                       │
│   ┌─────────────────────────────┐                                        │
│   │  Final synthesis to user   │ ◄─── No @mentions = conversation ends  │
│   └─────────────────────────────┘                                        │
│                                                                          │
└─────────────────────────────────────────────────────────────────────────┘
```

### Key Design Principle: Moderator Controls the Flow

The moderator is the traffic controller. After agents respond, the **moderator decides** what happens next:

1. **Continue with agents** - If responses are incomplete or unclear, @mention agents for follow-up
2. **Return to user** - If the question is fully answered, provide a synthesis WITHOUT any @mentions

This allows the moderator to go back and forth with agents as many times as needed until the user's question is properly answered.

### Component Architecture

```
src/main/group-chat/
├── group-chat-storage.ts      # Persistence (JSON files in app data)
├── group-chat-log.ts          # Chat history logging
├── group-chat-moderator.ts    # Moderator process management & prompts
├── group-chat-router.ts       # Message routing logic
└── group-chat-agent.ts        # Participant agent management
```

| Component                 | Purpose                                                        |
| ------------------------- | -------------------------------------------------------------- |
| `group-chat-storage.ts`   | CRUD operations for group chats, participants, history entries |
| `group-chat-log.ts`       | Append-only log of all messages (user, moderator, agents)      |
| `group-chat-moderator.ts` | Spawns moderator AI, defines system prompts                    |
| `group-chat-router.ts`    | Routes messages between user, moderator, and agents            |
| `group-chat-agent.ts`     | Adds/removes participant agents                                |

### Message Routing

#### Session ID Patterns

The router uses session ID patterns to identify message sources:

| Pattern                                              | Source            |
| ---------------------------------------------------- | ----------------- |
| `group-chat-{chatId}-moderator-{timestamp}`          | Moderator process |
| `group-chat-{chatId}-participant-{name}-{timestamp}` | Agent participant |

#### Routing Functions

```typescript
// User → Moderator
routeUserMessage(groupChatId, message, processManager, agentDetector, readOnly);

// Moderator → Agents (extracts @mentions, spawns agent processes)
routeModeratorResponse(groupChatId, message, processManager, agentDetector, readOnly);

// Agent → Back to moderator (triggers synthesis when all agents respond)
routeAgentResponse(groupChatId, participantName, message, processManager);

// Synthesis round (after all agents respond)
spawnModeratorSynthesis(groupChatId, processManager, agentDetector);
```

### The Synthesis Flow

When all agents finish responding:

1. `markParticipantResponded()` tracks pending responses
2. When last agent responds, `spawnModeratorSynthesis()` is called
3. Moderator receives all agent responses in chat history
4. Moderator either:
   - **@mentions agents** → Routes back to agents (loop continues)
   - **No @mentions** → Final response to user (loop ends)

This is enforced by `routeModeratorResponse()` which checks for @mentions:

```typescript
// Extract mentions and route to agents
const mentions = extractMentions(message, participants);
if (mentions.length > 0) {
	// Spawn agent processes, track pending responses
	for (const participantName of mentions) {
		// ... spawn batch process for agent
		participantsToRespond.add(participantName);
	}
	pendingParticipantResponses.set(groupChatId, participantsToRespond);
}
// If no mentions, message is logged but no agents are spawned
// = conversation turn complete, ball is back with user
```

### Moderator Prompts

Two key prompts control moderator behavior:

**MODERATOR_SYSTEM_PROMPT** - Base instructions for all moderator interactions:

- Assist user directly for simple questions
- Coordinate agents via @mentions when needed
- Control conversation flow
- Return to user only when answer is complete

**MODERATOR_SYNTHESIS_PROMPT** - Used when reviewing agent responses:

- Synthesize if responses are complete (NO @mentions)
- @mention agents if more info needed
- Keep going until user's question is answered

### Data Flow Example

```
User: "How does @Maestro and @RunMaestro.ai relate?"

1. routeUserMessage()
   - Logs message as "user"
   - Auto-adds @Maestro and @RunMaestro.ai as participants
   - Spawns moderator process with user message

2. Moderator responds: "Let me ask the agents. @Maestro @RunMaestro.ai explain..."
   routeModeratorResponse()
   - Logs message as "moderator"
   - Extracts mentions: ["Maestro", "RunMaestro.ai"]
   - Spawns batch processes for each agent
   - Sets pendingParticipantResponses = {"Maestro", "RunMaestro.ai"}

3. Agent "Maestro" responds
   routeAgentResponse()
   - Logs message as "Maestro"
   - markParticipantResponded() → pendingParticipantResponses = {"RunMaestro.ai"}
   - Not last agent, so no synthesis yet

4. Agent "RunMaestro.ai" responds
   routeAgentResponse()
   - Logs message as "RunMaestro.ai"
   - markParticipantResponded() → pendingParticipantResponses = {} (empty)
   - Last agent! Triggers spawnModeratorSynthesis()

5. Moderator synthesis
   - Receives all agent responses in chat history
   - Decision point:
     a) If needs more info: "@Maestro can you clarify..." → back to step 2
     b) If satisfied: "Here's how they relate..." (no @mentions) → done

6. Final response to user (no @mentions = turn complete)
```

### IPC Handlers

```typescript
// Group chat management
'groupchat:create': (name, moderatorAgentId) => Promise<GroupChat>
'groupchat:get': (id) => Promise<GroupChat | null>
'groupchat:list': () => Promise<GroupChat[]>
'groupchat:delete': (id) => Promise<void>

// Participant management
'groupchat:addParticipant': (chatId, name, agentId, cwd) => Promise<void>
'groupchat:removeParticipant': (chatId, name) => Promise<void>

// Messaging
'groupchat:sendMessage': (chatId, message, readOnly?) => Promise<void>

// State
'groupchat:getMessages': (chatId, limit?) => Promise<GroupChatMessage[]>
'groupchat:getHistory': (chatId) => Promise<GroupChatHistoryEntry[]>
```

### Events

```typescript
// Real-time updates to renderer
groupChatEmitters.emitMessage(chatId, message); // New message
groupChatEmitters.emitStateChange(chatId, state); // 'idle' | 'agent-working'
groupChatEmitters.emitParticipantsChanged(chatId, list); // Participant list updated
groupChatEmitters.emitHistoryEntry(chatId, entry); // New history entry
groupChatEmitters.emitModeratorUsage(chatId, usage); // Token usage stats
```

### Storage Structure

```
~/Library/Application Support/maestro/group-chats/
├── {chatId}/
│   ├── chat.json           # Group chat metadata
│   ├── log.jsonl           # Append-only message log
│   └── history.json        # Summarized history entries
```

---

## Web/Mobile Interface

<!-- doc-refs-ignore -->

Maestro's mobile and remote-control experience is the **web-desktop build**: the same React renderer (`src/renderer/`) compiled for the browser and served over a WebSocket IPC bridge. There is no longer a separate mobile React app - the legacy `src/web/mobile/` bundle was retired in Phase 06 and its portable touch hooks were hoisted into `src/renderer`. See [WEB-MOBILE.md](docs/agent-guides/WEB-MOBILE.md) for the full guide.

### Architecture

```
src/web-desktop/          # Browser entry point for the renderer
├── index.html            # HTML template (mobile viewport + PWA tags)
├── bootstrap.ts          # Boots the renderer against the WebSocket bridge
├── electron-shim.ts      # Browser stand-in for the Electron/preload API
└── sentry-shim.ts        # No-op Sentry shim for the browser build

src/web/public/           # PWA assets served into dist/web-desktop
├── manifest.json         # Web app manifest
└── sw.js                 # Service worker (PWA install + caching)
```

Touch and mobile affordances live in the shared renderer, gated on `isCoarsePointer()`:

- `src/renderer/utils/touch.ts` - touch primitives (haptics, pointer detection, gesture thresholds)
- `src/renderer/hooks/utils/` - `useSwipeGestures`, `useLongPress`, `useVoiceInput`, `useKeyboardVisibility`
- `src/renderer/components/TerminalTouchBar.tsx`, `shared/LongPressable.tsx` - touch-facing UI

> `src/web/` holds only the PWA assets (`public/`) and the service worker registration (`utils/serviceWorker.ts`, `utils/logger.ts`). The browser UI itself is `src/renderer/`.

### Communication

The web interface communicates with the desktop app via WebSocket:

```typescript
// Desktop broadcasts to web clients
window.maestro.web.broadcastUserInput(sessionId, input);
window.maestro.web.broadcastAutoRunState(sessionId, state);
window.maestro.web.broadcastTabChange(sessionId, tabId);

// Web client sends commands back
websocket.send({ type: 'command', sessionId, content });
```

### PWA Features

- Installable as standalone app
- Service worker for offline support
- Push notifications
- Responsive design for phones and tablets

---

## CLI Tool

Command-line interface for headless Maestro operations.

### Architecture

```
src/cli/
├── index.ts              # CLI entry point
├── commands/             # Command implementations
│   ├── list-agents.ts
│   ├── list-groups.ts
│   ├── list-playbooks.ts
│   ├── run-playbook.ts
│   ├── show-agent.ts
│   └── show-playbook.ts
├── output/               # Output formatters
│   ├── formatter.ts      # Human-readable output
│   └── jsonl.ts          # JSONL streaming output
└── services/             # CLI-specific services
    ├── agent-spawner.ts  # Agent process management
    ├── batch-processor.ts # Batch execution logic
    ├── playbooks.ts      # Playbook operations
    └── storage.ts        # Data persistence
```

### Available Commands

| Command                          | Description                 |
| -------------------------------- | --------------------------- |
| `maestro-cli list agents`        | List available AI agents    |
| `maestro-cli list groups`        | List session groups         |
| `maestro-cli list playbooks`     | List saved playbooks        |
| `maestro-cli show agent <id>`    | Show agent details          |
| `maestro-cli show playbook <id>` | Show playbook configuration |
| `maestro-cli playbook <id>`      | Execute a playbook          |

### Output Formats

- **Human-readable**: Formatted tables and text (default)
- **JSON**: `--json` on list and show commands prints one JSON document (`list ssh-remotes --json` is the exception: one JSON object per remote, one per line)
- **JSONL**: `--json` on run commands (`playbook <id>`, `goal-run`) streams one JSON event per line

---

## Shared Module

Cross-platform code shared between main process, renderer, web, and CLI.

### Files

```
src/shared/
├── index.ts              # Re-exports
├── types.ts              # Shared type definitions
├── theme-types.ts        # Theme interface shared across platforms
├── cli-activity.ts       # CLI activity tracking types
└── templateVariables.ts  # Template variable utilities
```

### Theme Types

```typescript
// Shared theme interface used by renderer, main (web server), and web client
interface Theme {
	id: ThemeId;
	name: string;
	mode: 'light' | 'dark' | 'vibe';
	colors: ThemeColors;
}
```

### Template Variables

Utilities for processing template variables in Custom AI Commands:

```typescript
// Available variables
{
	{
		date;
	}
} // YYYY-MM-DD
{
	{
		time;
	}
} // HH:MM:SS
{
	{
		datetime;
	}
} // Combined
{
	{
		cwd;
	}
} // Working directory
{
	{
		session;
	}
} // Session name
{
	{
		agent;
	}
} // Agent type
```

---

## Remote Access & Tunnels

Secure remote access to Maestro via Cloudflare Tunnels.

### Architecture

| Component               | Purpose                               |
| ----------------------- | ------------------------------------- |
| `tunnel-manager.ts`     | Manages cloudflared process lifecycle |
| `utils/cliDetection.ts` | Detects cloudflared installation      |
| `utils/networkUtils.ts` | Local IP detection for LAN access     |

### Tunnel Manager

```typescript
interface TunnelStatus {
	active: boolean;
	url?: string; // Public tunnel URL
	error?: string;
}

// IPC API
window.maestro.tunnel.start();
window.maestro.tunnel.stop();
window.maestro.tunnel.getStatus();
window.maestro.tunnel.onStatusChange(callback);
```

### Access Methods

1. **Local Network**: Direct IP access on same network
2. **Cloudflare Tunnel**: Secure public URL for remote access

### Security

- Tunnels require cloudflared CLI installed
- URLs are temporary and change on restart
- No authentication by default (consider network security)

---

## Error Handling Patterns

### IPC Handlers (Main Process)

**Pattern 1: Throw for critical failures**

```typescript
ipcMain.handle('process:spawn', async (_, config) => {
	if (!processManager) throw new Error('Process manager not initialized');
	return processManager.spawn(config);
});
```

**Pattern 2: Try-catch with boolean return**

```typescript
ipcMain.handle('git:isRepo', async (_, cwd) => {
	try {
		const result = await execFileNoThrow('git', ['rev-parse', '--is-inside-work-tree'], cwd);
		return result.exitCode === 0;
	} catch {
		return false;
	}
});
```

### Services (Renderer)

**Pattern: Never throw, return safe defaults**

```typescript
export const gitService = {
	async isRepo(cwd: string): Promise<boolean> {
		try {
			return await window.maestro.git.isRepo(cwd);
		} catch (error) {
			console.error('Git isRepo error:', error);
			return false;
		}
	},
};
```

### React Components

**Pattern: Try-catch with user-friendly errors**

```typescript
const handleFileLoad = async (path: string) => {
	try {
		const content = await window.maestro.fs.readFile(path);
		setFileContent(content);
	} catch (error) {
		console.error('Failed to load file:', error);
		setError('Failed to load file');
	}
};
```

### Summary

| Layer          | Pattern                                   |
| -------------- | ----------------------------------------- |
| IPC Handlers   | Throw critical, catch optional            |
| Services       | Never throw, safe defaults                |
| ProcessManager | Throw spawn failures, emit runtime events |
| Components     | Try-catch async, show UI errors           |
| Hooks          | Internal catch, expose error state        |

## Key Files for Common Tasks

| Task                                | Primary Files                                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add IPC handler                     | `src/main/ipc/handlers/` (handler module), `src/main/ipc/bootstrap/index.ts` (`setupIpcHandlers`), `src/main/preload/` (one module per namespace)                             |
| Add UI component                    | `src/renderer/components/`                                                                                                                                                    |
| Add browser/mobile touch affordance | `src/renderer/components/`, `src/renderer/utils/touch.ts`, `src/renderer/hooks/utils/` (gate on `isCoarsePointer()`; PWA assets in `src/web/public/`)                         |
| Add keyboard shortcut               | `src/renderer/constants/shortcuts.ts`, `App.tsx`                                                                                                                              |
| Add theme                           | `src/renderer/constants/themes.ts`                                                                                                                                            |
| Add modal                           | Component + `src/renderer/constants/modalPriorities.ts`                                                                                                                       |
| Add tab overlay menu                | See Tab Hover Overlay Menu pattern in [[CLAUDE-PATTERNS.md]]                                                                                                                  |
| Add setting                         | `src/shared/settingsMetadata.ts`, `src/renderer/stores/settingsStore.ts`, `searchableSettings.ts` + a `data-setting-id` wrapper (checklist: [[CLAUDE-SETTINGS.md]] §9)        |
| Add template variable               | `src/shared/templateVariables.ts`, `src/renderer/utils/templateVariables.ts`                                                                                                  |
| Modify system prompts               | `src/prompts/*.md` (wizard, Auto Run, etc.) or edit via **Maestro Prompts** tab in Settings                                                                                   |
| Customize prompts                   | Use **Maestro Prompts** tab in Settings, or edit `userData/core-prompts-customizations.json`                                                                                  |
| Add new prompt                      | `src/prompts/*.md`, `src/shared/promptDefinitions.ts` (add to `CORE_PROMPTS` array and `PROMPT_IDS`)                                                                          |
| Add Spec-Kit command                | `src/prompts/speckit/`, `src/main/speckit-manager.ts`                                                                                                                         |
| Add OpenSpec command                | `src/prompts/openspec/`, `src/main/openspec-manager.ts`                                                                                                                       |
| Add CLI command                     | `src/cli/commands/`, `src/cli/index.ts`                                                                                                                                       |
| Add new agent                       | `src/shared/agentIds.ts`, `src/main/agents/definitions.ts`, `src/main/agents/capabilities.ts`, `src/shared/agentMetadata.ts` - see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md) |
| Add agent output parser             | `src/main/parsers/`, `src/main/parsers/index.ts`                                                                                                                              |
| Add parquet viewer feature          | `src/renderer/components/ParquetViewer/` (UI), `src/main/parquet/` (query engine), `src/shared/parquet/` (filter language + wire types)                                       |
| Add agent session storage           | `src/main/storage/` (extend `BaseSessionStorage`), `src/main/storage/index.ts`                                                                                                |
| Add agent error patterns            | `src/shared/agentErrorPatterns.ts`                                                                                                                                            |
| Add agent context window            | `src/shared/agentConstants.ts` (`DEFAULT_CONTEXT_WINDOWS`, `FALLBACK_CONTEXT_WINDOW`)                                                                                         |
| Add playbook feature                | `src/cli/services/playbooks.ts`                                                                                                                                               |
| Add marketplace playbook            | `src/main/ipc/handlers/marketplace.ts` (import from GitHub)                                                                                                                   |
| Playbook import/export              | `src/main/ipc/handlers/playbooks.ts` (ZIP handling with assets)                                                                                                               |
| Modify wizard flow                  | `src/renderer/components/Wizard/` (see [[CLAUDE-WIZARD.md]])                                                                                                                  |
| Add tour step                       | `src/renderer/components/Wizard/tour/tourSteps.tsx`                                                                                                                           |
| Modify file linking                 | `src/renderer/utils/remarkFileLinks.ts` (remark plugin for `[[wiki]]` and path links)                                                                                         |
| Add documentation page              | `docs/*.md`, `docs/docs.json` (navigation)                                                                                                                                    |
| Add documentation screenshot        | `docs/screenshots/` (PNG, kebab-case naming)                                                                                                                                  |
| MCP server integration              | See [MCP Server docs](https://docs.runmaestro.ai/mcp-server)                                                                                                                  |
| Add stats/analytics feature         | `src/main/stats/stats-db.ts`, `src/main/ipc/handlers/stats.ts`                                                                                                                |
| Add Usage Dashboard chart           | `src/renderer/components/UsageDashboard/`                                                                                                                                     |
| Add Document Graph feature          | `src/renderer/components/DocumentGraph/`, `src/main/ipc/handlers/documentGraph.ts`                                                                                            |
| Add colorblind palette              | `src/renderer/constants/colorblindPalettes.ts`                                                                                                                                |
| Add performance metrics             | `src/shared/performance-metrics.ts`                                                                                                                                           |
| Capture/analyze perf trace          | `src/main/profiling/` (Chromium contentTracing capture), `scripts/analyze-perf-trace.mjs` (offline analysis), `CLAUDE-PERFORMANCE.md` -> Field Performance Traces             |
| Add power management                | `src/main/power-manager.ts`, `src/main/ipc/handlers/system.ts`                                                                                                                |
| Spawn agent with SSH support        | `src/main/utils/ssh-spawn-wrapper.ts` (required for SSH remote execution)                                                                                                     |
| Modify file preview tabs            | `TabBar.tsx`, `FilePreview.tsx`, `MainPanel.tsx` (see ARCHITECTURE.md → File Preview Tab System)                                                                              |
| Add Director's Notes feature        | `src/renderer/components/DirectorNotes/`, `src/shared/directorNotesNarrative.ts`, `src/shared/directorNotesGrouping.ts`, `src/main/ipc/handlers/director-notes.ts`            |
| Add Encore Feature                  | `src/renderer/types/index.ts` (flag), `src/shared/plugins/first-party.ts` (tile + settings body), gating checklist in [[CLAUDE-PATTERNS.md]] §12                              |
| Modify history components           | `src/renderer/components/History/`                                                                                                                                            |
| Modify history activity graph       | `src/renderer/components/History/ActivityGraph.tsx`, `src/main/utils/history-bucket-cache.ts` (disk-cached aggregates), `src/main/utils/history-bucket-builder.ts`            |
| Modify Auto Run Thought Stream      | `src/renderer/stores/thoughtStreamStore.ts`, `ThoughtStreamPanel.tsx`, `useThoughtStream{Capture,Tool}Listener.ts`, `src/renderer/utils/toolActivityLabel.ts`                 |
| Add Cue event type                  | `src/main/cue/cue-types.ts`, `src/main/cue/cue-engine.ts`                                                                                                                     |
| Add Cue template variable           | `src/shared/templateVariables.ts`, `src/main/cue/cue-executor.ts`                                                                                                             |
| Modify Cue modal                    | `src/renderer/components/CueModal/`                                                                                                                                           |
| Configure Cue engine                | `src/main/cue/cue-engine.ts`, `src/main/ipc/handlers/cue.ts`                                                                                                                  |
| Add terminal feature                | `src/renderer/components/XTerminal.tsx`, `src/renderer/components/TerminalView.tsx`                                                                                           |
| Modify terminal tabs                | `src/renderer/utils/terminalTabHelpers.ts`, `src/renderer/stores/tabStore.ts`                                                                                                 |
