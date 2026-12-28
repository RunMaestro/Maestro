/**
 * OMP Workbench - shared contract for the first-party experimental plugin
 * (`com.maestro.omp-workbench`, Encore flag `ompWorkbench`).
 *
 * Keeps all pure types, settings resolution, working-directory delete safety
 * guards, background-job snapshots, live OMP runtime telemetry frames, and
 * editable todo item helpers in one bundle-safe module shared across main,
 * preload, renderer, and CLI.
 */

export const OMP_WORKBENCH_ENCORE_FLAG = 'ompWorkbench' as const;
export const OMP_WORKBENCH_SETTINGS_KEY = 'ompWorkbenchSettings' as const;

/**
 * Local RPC & ACP harnesses managed by the Workbench native runtime.
 * Deliberately excludes `claude-code` (kept on stock CLI/PTY) and `codex`.
 */
export const WORKBENCH_NATIVE_HARNESS_IDS: ReadonlySet<string> = new Set([
	'omp',
	'pi',
	'antigravity',
	'grok',
	'qwen3-coder',
	'factory-droid',
]);

export function isWorkbenchNativeHarness(toolType?: string | null): boolean {
	return typeof toolType === 'string' && WORKBENCH_NATIVE_HARNESS_IDS.has(toolType);
}

export interface OmpWorkbenchSettings {
	/** Keep a warm `omp --mode rpc-ui` process alive per tab across turns and use non-destructive abort. */
	warmRpc: boolean;
	/** Default local OMP tabs to native RPC automatically when OMP Workbench is enabled. */
	autoNativeOmp: boolean;
	/** Skip bulky interactive wrapper prompts, post-turn synopsis turns, and full-model tab naming. */
	leanInteractiveWrapper: boolean;
	/** Show the compact high-density power status bar (model, mode, path, git, tokens, cache, cost, context). */
	powerStatusBar: boolean;
	/** Allow direct add/edit/toggle/delete/reorder edits on the live AgentTaskListBar. */
	editableTodos: boolean;
	/** Enforce hard path-safety guards on working-directory deletion (blocking ~, roots, shared folders). */
	deletePathGuards: boolean;
	/** Stream and tail-index OMP transcripts larger than 100 MB instead of skipping them. */
	largeTranscriptStreaming: boolean;
	/** Optional Vim keybindings (NORMAL/INSERT) inside Maestro's chat composer. */
	composerVimMode: boolean;
}

export const DEFAULT_OMP_WORKBENCH_SETTINGS: Readonly<OmpWorkbenchSettings> = Object.freeze({
	warmRpc: true,
	autoNativeOmp: true,
	leanInteractiveWrapper: true,
	powerStatusBar: true,
	editableTodos: true,
	deletePathGuards: true,
	largeTranscriptStreaming: true,
	composerVimMode: false,
});

export function resolveOmpWorkbenchSettings(raw: unknown): OmpWorkbenchSettings {
	const stored = (raw && typeof raw === 'object' ? raw : {}) as Partial<
		Record<keyof OmpWorkbenchSettings, unknown>
	>;
	return {
		warmRpc:
			typeof stored.warmRpc === 'boolean' ? stored.warmRpc : DEFAULT_OMP_WORKBENCH_SETTINGS.warmRpc,
		autoNativeOmp:
			typeof stored.autoNativeOmp === 'boolean'
				? stored.autoNativeOmp
				: DEFAULT_OMP_WORKBENCH_SETTINGS.autoNativeOmp,
		leanInteractiveWrapper:
			typeof stored.leanInteractiveWrapper === 'boolean'
				? stored.leanInteractiveWrapper
				: DEFAULT_OMP_WORKBENCH_SETTINGS.leanInteractiveWrapper,
		powerStatusBar:
			typeof stored.powerStatusBar === 'boolean'
				? stored.powerStatusBar
				: DEFAULT_OMP_WORKBENCH_SETTINGS.powerStatusBar,
		editableTodos:
			typeof stored.editableTodos === 'boolean'
				? stored.editableTodos
				: DEFAULT_OMP_WORKBENCH_SETTINGS.editableTodos,
		deletePathGuards:
			typeof stored.deletePathGuards === 'boolean'
				? stored.deletePathGuards
				: DEFAULT_OMP_WORKBENCH_SETTINGS.deletePathGuards,
		largeTranscriptStreaming:
			typeof stored.largeTranscriptStreaming === 'boolean'
				? stored.largeTranscriptStreaming
				: DEFAULT_OMP_WORKBENCH_SETTINGS.largeTranscriptStreaming,
		composerVimMode:
			typeof stored.composerVimMode === 'boolean'
				? stored.composerVimMode
				: DEFAULT_OMP_WORKBENCH_SETTINGS.composerVimMode,
	};
}

// ============================================================================
// Working-directory delete safety guard (pure, platform-aware)
// ============================================================================

export interface DirectoryDeleteGuardContext {
	/** Candidate directory to be moved to trash. */
	targetPath: string;
	/** Current user's home directory (`os.homedir()`), if known. */
	homeDir?: string;
	/** Whether this session is a Maestro-managed git worktree child. */
	isWorktreeChild?: boolean;
	/** Whether other Maestro sessions/threads share or sit inside this directory. */
	sharedByOtherSessions?: boolean;
	/** Whether the directory contains nested git repositories (a parent workspace like ~/Software). */
	containsNestedRepos?: boolean;
}

export interface DirectoryDeleteGuardVerdict {
	allowed: boolean;
	reason: string | null;
}

const PROTECTED_HOME_SUBDIRS = new Set([
	'desktop',
	'documents',
	'downloads',
	'pictures',
	'videos',
	'music',
	'software',
	'projects',
	'repos',
	'code',
	'dev',
	'src',
	'workspace',
	'workspaces',
	'appdata',
	'library',
]);

const PROTECTED_SYSTEM_ROOTS = new Set([
	'/',
	'/users',
	'/home',
	'/etc',
	'/usr',
	'/var',
	'/opt',
	'/bin',
	'/sbin',
	'/tmp',
	'/system',
	'/applications',
	'c:/windows',
	'c:/windows/system32',
	'c:/users',
	'c:/program files',
	'c:/program files (x86)',
	'c:/programdata',
]);

function normalizeGuardPath(input: string): string {
	const trimmed = input.trim().replace(/\\/g, '/');
	if (!trimmed) return '';
	// Preserve bare `/` or Windows drive root `c:/`
	if (trimmed === '/') return '/';
	const withoutTrailing = trimmed.replace(/\/+$/, '');
	if (/^[a-zA-Z]:$/.test(withoutTrailing)) {
		return `${withoutTrailing.toLowerCase()}/`;
	}
	return withoutTrailing.toLowerCase();
}

/**
 * Decide whether a working directory may ever be offered for trash/erasure from
 * an agent-delete flow. Returns `{ allowed: false, reason }` for home dirs,
 * filesystem/drive roots, OS folders, common top-level workspace parents
 * (`~/Software`, `~/Projects`, etc.), shared directories, and parent folders
 * containing nested git repos.
 */
export function checkWorkingDirectoryDeleteSafety(
	ctx: DirectoryDeleteGuardContext
): DirectoryDeleteGuardVerdict {
	const norm = normalizeGuardPath(ctx.targetPath);
	if (!norm) {
		return { allowed: false, reason: 'Working directory path is empty.' };
	}

	// Filesystem root (`/` or `C:/`)
	if (norm === '/' || /^[a-z]:\/$/.test(norm)) {
		return {
			allowed: false,
			reason: 'Filesystem and drive roots can never be deleted from Maestro.',
		};
	}

	// Well-known OS system directories
	if (PROTECTED_SYSTEM_ROOTS.has(norm) || norm.startsWith('c:/windows/')) {
		return {
			allowed: false,
			reason: 'System directories cannot be deleted from Maestro.',
		};
	}

	// User home directory or top-level container folder inside home (`~/Software`, `~/Documents`, etc.)
	if (ctx.homeDir) {
		const normHome = normalizeGuardPath(ctx.homeDir);
		if (normHome && norm === normHome) {
			return {
				allowed: false,
				reason: 'Your home directory can never be deleted from Maestro.',
			};
		}
		if (normHome && norm.startsWith(`${normHome}/`)) {
			const rel = norm.slice(normHome.length + 1);
			if (!rel.includes('/') && PROTECTED_HOME_SUBDIRS.has(rel)) {
				return {
					allowed: false,
					reason: `Top-level folder "${ctx.targetPath}" is protected from deletion.`,
				};
			}
		}
	}

	if (ctx.sharedByOtherSessions) {
		return {
			allowed: false,
			reason: 'Other Maestro agents or threads still reference this directory.',
		};
	}

	if (ctx.containsNestedRepos) {
		return {
			allowed: false,
			reason: 'This directory contains nested git repositories and cannot be trashed.',
		};
	}

	if (ctx.isWorktreeChild === false) {
		return {
			allowed: false,
			reason:
				'Only isolated Maestro-created worktrees can be deleted on disk from this dialog. Delete the folder in your file manager if you truly want to remove it.',
		};
	}

	return { allowed: true, reason: null };
}

// ============================================================================
// Live OMP runtime events, background jobs & subagent previews
// ============================================================================

export type OmpBackgroundJobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface OmpBackgroundJob {
	id: string;
	sessionId: string;
	tabId?: string;
	type: string;
	label: string;
	command?: string;
	cwd?: string;
	status: OmpBackgroundJobStatus;
	startedAt: number;
	endedAt?: number;
	exitCode?: number;
	outputTail: string;
	owner?: string;
}

export interface OmpSubagentPreview {
	id: string;
	sessionId: string;
	tabId?: string;
	label: string;
	model?: string;
	status: 'running' | 'completed' | 'failed' | 'cancelled';
	latestActivity?: string;
	startedAt: number;
	endedAt?: number;
}

export interface OmpRuntimeBadge {
	key: string;
	text: string;
	updatedAt: number;
}

export interface OmpSlashCommand {
	name: string;
	description?: string;
	hint?: string;
	aliases?: string[];
	source?: string;
}

export interface OmpTodoTask {
	id?: string;
	content: string;
	status: 'pending' | 'in_progress' | 'completed';
	activeForm?: string;
}

export interface OmpTodoPhase {
	id?: string;
	name: string;
	tasks: OmpTodoTask[];
}

export interface HarnessWorkbenchCapabilities {
	warmSession: boolean;
	warmTransport: 'omp-rpc' | 'pi-rpc' | 'acp' | 'sdk' | 'server' | 'none';
	nonDestructiveAbort: boolean;
	liveCommands: boolean;
	liveModes: boolean;
	liveConfigOptions: boolean;
	liveTodos: boolean;
	directTodoSync: boolean;
	sessionTree: boolean;
	sessionFork: boolean;
	stackConfig: boolean;
}

const DEFAULT_CAPABILITIES: HarnessWorkbenchCapabilities = {
	warmSession: false,
	warmTransport: 'none',
	nonDestructiveAbort: false,
	liveCommands: false,
	liveModes: false,
	liveConfigOptions: false,
	liveTodos: true,
	directTodoSync: false,
	sessionTree: false,
	sessionFork: false,
	stackConfig: false,
};

const HARNESS_WORKBENCH_CAPABILITIES: Record<string, HarnessWorkbenchCapabilities> = {
	omp: {
		warmSession: true,
		warmTransport: 'omp-rpc',
		nonDestructiveAbort: true,
		liveCommands: true,
		liveModes: true,
		liveConfigOptions: true,
		liveTodos: true,
		directTodoSync: true,
		sessionTree: true,
		sessionFork: true,
		stackConfig: true,
	},
	pi: {
		warmSession: true,
		warmTransport: 'pi-rpc',
		nonDestructiveAbort: true,
		liveCommands: true,
		liveModes: false,
		liveConfigOptions: true,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: true,
		sessionFork: true,
		stackConfig: true,
	},
	antigravity: {
		warmSession: true,
		warmTransport: 'acp',
		nonDestructiveAbort: true,
		liveCommands: true,
		liveModes: true,
		liveConfigOptions: true,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: true,
		stackConfig: true,
	},
	grok: {
		warmSession: true,
		warmTransport: 'acp',
		nonDestructiveAbort: true,
		liveCommands: true,
		liveModes: true,
		liveConfigOptions: true,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: false,
	},
	'qwen3-coder': {
		warmSession: true,
		warmTransport: 'acp',
		nonDestructiveAbort: true,
		liveCommands: true,
		liveModes: true,
		liveConfigOptions: true,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: false,
	},
	'factory-droid': {
		warmSession: true,
		warmTransport: 'acp',
		nonDestructiveAbort: true,
		liveCommands: true,
		liveModes: true,
		liveConfigOptions: true,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: false,
	},
	'claude-code': {
		warmSession: false,
		warmTransport: 'none',
		nonDestructiveAbort: false,
		liveCommands: true,
		liveModes: false,
		liveConfigOptions: false,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: true,
	},
	codex: {
		warmSession: true,
		warmTransport: 'server',
		nonDestructiveAbort: true,
		liveCommands: false,
		liveModes: false,
		liveConfigOptions: false,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: true,
	},
	opencode: {
		warmSession: true,
		warmTransport: 'server',
		nonDestructiveAbort: true,
		liveCommands: false,
		liveModes: false,
		liveConfigOptions: false,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: false,
	},
	kilo: {
		warmSession: true,
		warmTransport: 'server',
		nonDestructiveAbort: true,
		liveCommands: false,
		liveModes: false,
		liveConfigOptions: false,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: false,
	},
	'copilot-cli': {
		warmSession: true,
		warmTransport: 'sdk',
		nonDestructiveAbort: true,
		liveCommands: false,
		liveModes: false,
		liveConfigOptions: false,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: false,
	},
	hermes: {
		warmSession: true,
		warmTransport: 'server',
		nonDestructiveAbort: true,
		liveCommands: false,
		liveModes: false,
		liveConfigOptions: false,
		liveTodos: true,
		directTodoSync: false,
		sessionTree: false,
		sessionFork: false,
		stackConfig: false,
	},
	'gemini-cli': {
		...DEFAULT_CAPABILITIES,
	},
};

export function getHarnessWorkbenchCapabilities(toolType?: string): HarnessWorkbenchCapabilities {
	if (!toolType) return DEFAULT_CAPABILITIES;
	return HARNESS_WORKBENCH_CAPABILITIES[toolType] ?? DEFAULT_CAPABILITIES;
}

export interface OmpLiveModeOption {
	id: string;
	name: string;
	description?: string;
}

export interface OmpLiveModelOption {
	id: string;
	name: string;
}

export interface OmpLiveConfigOption {
	id: string;
	name: string;
	category?: string;
	currentValue: string;
	options: Array<{ value: string; name: string }>;
}

export interface OmpLiveSessionState {
	provider?: string;
	modelId?: string;
	modelProvider?: string;
	modelName?: string;
	thinkingLevel?: string;
	thinkingLevels?: string[];
	fastModeActive?: boolean;
	fastModeEnabled?: boolean;
	slowModeSupported?: boolean;
	slowModeEnabled?: boolean;
	goal?: string | null;
	tokensPerSecond?: number;
	todoPhases?: OmpTodoPhase[];
	sessionFile?: string;
	/** The name an ACP agent gave its session. */
	sessionTitle?: string;
	currentModeId?: string;
	availableModes?: OmpLiveModeOption[];
	availableModels?: OmpLiveModelOption[];
	configOptions?: OmpLiveConfigOption[];
	supportsFork?: boolean;
}

export interface OmpModelRoleEntry {
	role: string;
	spec: string;
	provider?: string;
	modelId?: string;
	effort?: string;
}

export interface OmpCustomAgentEntry {
	name: string;
	description: string;
	model?: string;
	thinkingLevel?: string;
	tools?: string[];
	filePath: string;
}

export interface OmpAccountBinding {
	pattern: string;
	account: string;
}

export interface OmpModelPromptOverride {
	pattern: string;
	preview: string;
}

export interface OmpStackConfig {
	provider?: string;
	providerLabel?: string;
	ompConfigDir: string;
	modelRoles: OmpModelRoleEntry[];
	agents: OmpCustomAgentEntry[];
	accountBindings: OmpAccountBinding[];
	modelPrompts: OmpModelPromptOverride[];
	steeringMode?: string;
	interruptMode?: string;
	compactionThresholdPercent?: number;
}

export interface OmpSessionTreeNode {
	id: string;
	parentId: string | null;
	type: string;
	timestamp?: string;
	label: string;
	role?: string;
	preview?: string;
	children: OmpSessionTreeNode[];
}

export interface OmpSessionTreeResult {
	source: 'rpc' | 'jsonl';
	leafId: string | null;
	roots: OmpSessionTreeNode[];
}

export interface OmpScratchpadFolderCandidate {
	path: string;
	label: string;
	category: 'current' | 'recent' | 'workspace' | 'home' | 'temp';
	isGitRepo?: boolean;
}

export interface OmpBranchPrInfo {
	number: number;
	url: string;
	state: string;
	isDraft: boolean;
}

export interface OmpWorkbenchRuntimeEvent {
	sessionId: string;
	tabId?: string;
	/** Provider id owning this runtime event (e.g. `omp`, `antigravity`, `pi`, `claude-code`). */
	provider?: string;
	kind:
		| 'status'
		| 'widget'
		| 'notify'
		| 'compaction'
		| 'mode'
		| 'job'
		| 'subagent'
		| 'commands'
		| 'state'
		| 'warm_state'
		| 'session_cleared';
	timestamp: number;
	/** Optional level for notify toasts. */
	level?: 'info' | 'warning' | 'error';
	/** Short display text / toast message / mode name. */
	text?: string;
	/** Key for status/widget updates (empty text clears the key). */
	key?: string;
	/** Active mode name (e.g. `goal`, `goal_paused`, `plan`, `none`). */
	mode?: string;
	/** Whether an OMP warm RPC process is currently resident for this session/tab. */
	warm?: boolean;
	/** Background job update payload. */
	job?: OmpBackgroundJob;
	/** Subagent preview update payload. */
	subagent?: OmpSubagentPreview;
	/** Slash commands pushed by OMP `available_commands_update`. */
	commands?: OmpSlashCommand[];
	/** Live session state synchronized from OMP `get_state` / `set_todos`. */
	liveState?: OmpLiveSessionState;
}

// ============================================================================
// Editable live todo helpers
// ============================================================================

export interface EditableTodoDraftItem {
	id: string;
	content: string;
	status: 'pending' | 'in_progress' | 'completed';
	activeForm?: string;
}

export function todoPhasesToDraftItems(phases: readonly OmpTodoPhase[]): EditableTodoDraftItem[] {
	const items: EditableTodoDraftItem[] = [];
	for (let p = 0; p < phases.length; p++) {
		const phase = phases[p];
		if (!phase || !Array.isArray(phase.tasks)) continue;
		for (let t = 0; t < phase.tasks.length; t++) {
			const task = phase.tasks[t];
			if (!task || typeof task.content !== 'string') continue;
			items.push({
				id: task.id || `omp-todo-${p}-${t}`,
				content: task.content,
				status:
					task.status === 'completed' || task.status === 'in_progress' ? task.status : 'pending',
				activeForm: task.activeForm,
			});
		}
	}
	return items;
}

export function draftItemsToTodoPhases(
	items: readonly EditableTodoDraftItem[],
	phaseName = 'Tasks'
): OmpTodoPhase[] {
	if (items.length === 0) return [];
	return [
		{
			name: phaseName,
			tasks: items.map((item) => ({
				content: item.content,
				status: item.status,
				...(item.activeForm ? { activeForm: item.activeForm } : {}),
			})),
		},
	];
}

/** Format user edits to the live todo HUD as a concise steering note for the agent. */
export function formatTodoEditSteeringNote(items: readonly EditableTodoDraftItem[]): string {
	const lines = items.map((item) => {
		const mark =
			item.status === 'completed' ? '[x]' : item.status === 'in_progress' ? '[-]' : '[ ]';
		return `- ${mark} ${item.content}`;
	});
	return [
		'Updated live todo list from user:',
		...(lines.length > 0 ? lines : ['- (all tasks cleared)']),
		'Follow this updated checklist for remaining work.',
	].join('\n');
}

// ============================================================================
// Recent External Session Discovery & Thread Import
// ============================================================================

export interface OmpRecentSessionCandidate {
	/** Provider toolType (e.g. 'omp', 'pi', 'antigravity', 'claude-code', 'codex', ...). */
	provider: string;
	/** Provider-native session / conversation id used to resume the thread. */
	sessionId: string;
	/** Authoritative working directory recorded in the session. */
	cwd: string;
	/** Best display title (explicit title, slug, or truncated first prompt). */
	title: string;
	/** First user prompt preview for quick scanning. */
	firstMessage: string;
	/** Approximate or exact message count. */
	messageCount: number;
	/** Epoch ms when the session was last active. */
	modifiedAt: number;
	/** Epoch ms when the session was created (falls back to modifiedAt). */
	createdAt: number;
	/** Optional backing file path (used for fast Pi JSONL hydration). */
	sourceFilePath?: string;
	/** Size in bytes on disk when known. */
	sizeBytes?: number;
}

export interface OmpRecentSessionsRequest {
	/** Lookback window in hours (default 24, clamped to 1..720). */
	sinceHours?: number;
	/** Optional subset of providers to scan; omit to scan all supported local providers. */
	providers?: string[];
	/** Maximum number of sessions returned (default 200). */
	limit?: number;
}

export interface OmpRecentSessionsResult {
	sessions: OmpRecentSessionCandidate[];
	sinceHours: number;
	scannedProviders: string[];
	scannedAt: number;
}

export interface OmpRecentSessionTranscriptMessage {
	role: 'user' | 'assistant';
	content: string;
	timestamp: number;
	uuid?: string;
}

export interface OmpSessionSyncRequest {
	provider: string;
	sessionId: string;
	cwd?: string;
	/** Owning Maestro agent ID so account-scoped directories (e.g. custom GROK_HOME) are respected. */
	ownerAgentId?: string;
}

export interface OmpSessionSyncState {
	/** True when the backing session store exists on local disk. */
	found: boolean;
	/** Opaque content/stat fingerprint that changes whenever external turns are written. */
	fingerprint: string | null;
	/** Latest observed modification timestamp on disk (epoch ms). */
	modifiedAt: number;
	/** File size on disk when applicable. */
	sizeBytes: number;
	/** Resolved backing file path when applicable (e.g. OMP/Pi `.jsonl`). */
	sourceFilePath?: string;
}

export interface OmpRefreshExternalSessionRequest {
	sessionId: string;
	tabId: string;
	prefetchedDiskState?: OmpSessionSyncState;
}

export interface OmpRefreshExternalSessionResult {
	ok: boolean;
	changed: boolean;
	ambiguous: boolean;
	messageCount: number;
	diskState?: OmpSessionSyncState;
	/** Authoritative merged logs persisted on the host when `changed` is true. */
	logs?: Array<{
		id: string;
		timestamp: number;
		source: string;
		text: string;
		images?: string[];
		metadata?: Record<string, unknown>;
	}>;
	reason?: string;
}
