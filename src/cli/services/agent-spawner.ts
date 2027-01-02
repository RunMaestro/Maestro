// Agent spawner service for CLI
// Spawns agent CLIs and parses their output

import { redactSecrets } from '../../shared/redactSecrets';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type {
	AdditionalDirectory,
	AgentError,
	AgentSshRemoteConfig,
	SshRemoteConfig,
	ToolType,
	UsageStats,
	SessionInfo,
} from '../../shared/types';
import { createOutputParser } from '../../shared/maestro-lib/parsers/parser-factory';
import {
	isToolUseEvent,
	type AgentOutputParser,
	type ParsedEvent,
} from '../../shared/maestro-lib/parsers/agent-output-parser';
import { ClaudeOutputParser } from '../../shared/maestro-lib/parsers/claude-output-parser';
import { readClaudeTurnBaseline } from '../../shared/claudeCostTracker';
import { withEffortSupport } from '../../shared/maestro-lib/launch/opencode-effort';
import {
	getAgentDefinition,
	type AgentDefinition,
} from '../../shared/maestro-lib/providers/definitions';
import {
	agentCanReadImages,
	getAgentCapabilities,
	hasCapability,
} from '../../shared/maestro-lib/providers/capabilities';
import {
	buildAgentLaunchPlan,
	describeUndeliveredSecrets,
	type AgentLaunchPlanResult,
} from '../../shared/maestro-lib/launch/launch-plan';
import { windowsShellReason } from '../../shared/maestro-lib/launch/windows-command';
import {
	planImageDelivery,
	writeImageTempFile,
} from '../../shared/maestro-lib/launch/image-delivery';
import { buildStreamJsonMessage } from '../../shared/maestro-lib/launch/stream-json-message';
import { removeTempFiles } from '../../shared/maestro-lib/run/pipe-spawn';
import type { ProjectKnowledge } from '../../shared/maestro-lib/translation/types';
import {
	encodeStdinPrompt,
	resolveSystemPromptDelivery,
	type PromptFileDestination,
	type SystemPromptDelivery,
} from '../../shared/maestro-lib/launch/prompt-delivery';
import {
	SYSTEM_PROMPT_TEMP_FILE_TTL_MS,
	systemPromptTempFileName,
} from '../../shared/maestro-lib/turns/args';
import { buildChildProcessEnv } from '../../shared/maestro-lib/launch/env';
import { checkBinaryExists, checkCustomPath } from '../../shared/maestro-lib/launch/path-prober';
import { withOpenCodeUserDenyRules } from '../../main/agents/opencode-config';
import { BACKGROUND_STOP_GRACE_MS } from '../../shared/maestro-lib/control/termination';
import {
	startTurn,
	turnProcessSpecFromPlan,
	DEFAULT_STDERR_TAIL_LIMIT,
	type StartTurnOptions,
	type TurnProcessSpec,
} from '../../shared/maestro-lib/run/start-turn';
import { TurnCapture, usageReportingFor } from '../../shared/maestro-lib/run/turn-capture';
import { replaceUsageStats } from '../../shared/maestro-lib/streaming/usage-totals';
import type { TurnOutcome } from '../../shared/maestro-lib/streaming/turn-outcome';
import { resolveCliTurnResult, interruptedResult, spawnFailureResult } from './turn-result';
import { getAgentCustomPath, readAgentConfig, readSettingValue, readSshRemotes } from './storage';
import { prepareCliRunOn, reportedCliModelWindow } from './run-on';
import type { TurnRefusal } from '../../shared/modelRefusal';
import { refusalLaunchSettings } from '../../shared/refusalSideStep';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { projectTabProvider } from '../../shared/maestro-lib/agents/providerSwap';
import {
	createUnattendedSideStep,
	runSideSteppedTurn,
	type UnattendedTurn,
} from '../../shared/maestro-lib/refusal/unattended';
import {
	joinDeclinedStepReply,
	planDeclinedStep,
} from '../../shared/maestro-lib/refusal/declined-step';
import type { RefusalTurnTarget } from '../../shared/refusalSideStep';
import { checkReplyInApp } from './refusal-check';
import { runOnHarnessMode, type ResolvedRunOn } from '../../shared/local-models/run-on';
import { resolveAgentBinary } from '../../shared/maestro-lib/launch/agent-binary';
import { generateUUID } from '../../shared/uuid';
import type { QuerySource } from '../../shared/querySource';
import { buildConsultChainEnv, type ConsultChain } from '../../shared/consultBudget';
import { isWindows } from '../../shared/platformDetection';
import { embedSystemPromptInPrompt } from '../../shared/embeddedSystemPrompt';
import {
	describeEffortRejection,
	noteEffortRejection,
	parseEffortRejection,
} from '../../shared/effortRejection';
import {
	applyAgentConfigOverrides,
	buildAdditionalDirArgs,
	inheritedSpawnEnv,
} from '../../shared/maestro-lib/launch/agent-args';
import { superviseAgentProcess, assertHeadlessIdleProfile } from './agent-process-supervisor';
import {
	CODEX_STARTUP_TIMEOUT_MS,
	HEADLESS_IDLE_PROFILE,
	type HeadlessIdleProfile,
} from '../../shared/plugins/headless-agent-timeouts';
import {
	buildMcpInjection,
	mergeMcpInjectionArgs,
	MCP_CONFIG_BY_AGENT,
} from '../../shared/plugins/mcp-agent-config';
import type { AgentSendProgressEvent } from '../../shared/plugins/rpc-protocol';
import { buildCliWakaTimeHeartbeat } from './wakatime';
import {
	getClaudeTokenMode,
	getClaudeTokenSourceFields,
	type ClaudeTokenSourceFields,
} from '../../shared/claudeTokenMode';
import type { LaunchPermissionMode } from '../../shared/maestro-lib/launch/env';
import {
	resolveClaudeSpawnModeCore,
	applyClaudeSpawnDecision,
	buildRemoteInteractiveSpawn,
	createStandaloneClaudeSpawnCoreDeps,
	type ClaudeSpawnCoreDeps,
} from '../../shared/maestro-lib/launch/interactive-mode';
import {
	resolveHarnessControlMode,
	type HarnessControlMode,
} from '../../shared/maestro-lib/providers/native-control';
import type {
	HarnessInteractionRequest,
	HarnessInteractionResolution,
} from '../../shared/harness-control/types';
import { countMarkdownTasks, listUncheckedTaskTexts } from '../../shared/markdownTaskScan';

// Types from the SSH wrapper are imported type-only so no runtime module load
// happens for non-SSH sessions - the SSH chain pulls in execFile/which helpers
// that aren't needed when a session runs locally. The wrapSpawnWithSsh
// implementation is dynamically imported inside maybeWrapSpawnWithSsh().
type SshSpawnWrapConfig =
	import('../../shared/maestro-lib/launch/ssh-spawn-wrapper').SshSpawnWrapConfig;
type SshSpawnWrapResult =
	import('../../shared/maestro-lib/launch/ssh-spawn-wrapper').SshSpawnWrapResult;

/**
 * Locate the maestro-p script shipped beside the bundled CLI. esbuild emits the
 * CLI as `dist/cli/maestro-cli.js` (CJS), so `__dirname` at runtime is
 * `dist/cli/`, where `maestro-p.js` is a sibling. Returns null when it isn't
 * readable there - the resolver then falls the spawn back to API rather than
 * failing, so a CLI without maestro-p degrades safely.
 */
function getCliMaestroPBinPath(): string | null {
	// Bundled CLI: dist/cli/maestro-cli.js has __dirname=dist/cli.
	// Main-process import: tsc emits this module at dist/cli/services/, one
	// level deeper, while the bundled maestro-p script stays at dist/cli/.
	for (const candidate of [
		path.join(__dirname, 'maestro-p.js'),
		path.resolve(__dirname, '..', 'maestro-p.js'),
	]) {
		try {
			fs.accessSync(candidate, fs.constants.R_OK);
			return candidate;
		} catch {
			// Check the next compiled layout.
		}
	}
	return null;
}

/**
 * CLI-side collaborators for the shared Claude spawn-mode decision core. Mirrors
 * the desktop `defaultDeps` in `resolveClaudeSpawnMode.ts`, but with lightweight,
 * native-free implementations so the `maestro-cli` bundle (no electron-store, no
 * SQLite) can run the SAME decision every desktop surface runs. This is what
 * makes the per-agent Claude token source honored for CLI Auto Run / playbooks /
 * `send` exactly as it is for the desktop chat.
 */
const cliSpawnCoreDeps: ClaudeSpawnCoreDeps = createStandaloneClaudeSpawnCoreDeps({
	getMaestroPBinPath: getCliMaestroPBinPath,
	logger: {
		warn: (message, context, meta) =>
			console.error(`[${context ?? 'ClaudeSpawn'}] ${message}`, meta ?? ''),
		debug: () => {},
	},
});

async function maybeWrapSpawnWithSsh(
	config: SshSpawnWrapConfig,
	sshConfig: AgentSshRemoteConfig,
	selectedRemote?: SshRemoteConfig
): Promise<SshSpawnWrapResult> {
	selectedRemote = selectedRemote ? structuredClone(selectedRemote) : undefined;
	const { wrapSpawnWithSsh } = await import('../../main/utils/ssh-spawn-wrapper');
	return wrapSpawnWithSsh(config, sshConfig, {
		getSshRemotes: () => (selectedRemote ? [selectedRemote] : readSshRemotes()),
	});
}

type SpawnOverrides = Pick<
	SpawnAgentOptions,
	| 'permissionMode'
	| 'customModel'
	| 'customEffort'
	| 'cyberAccessProgram'
	| 'customArgs'
	| 'customEnvVars'
	| 'gatewayUrl'
	| 'runOn'
	| 'requiredSecrets'
	| 'projectKnowledge'
	| 'globalEnvVars'
	| 'agentConfigValues'
	| 'agentCommand'
	| 'sessionCustomPath'
	| 'appendSystemPrompt'
	| 'additionalDirectories'
	| 'querySource'
	| 'consultChain'
	| 'signal'
	| 'pluginRunProofFile'
	| 'mcpCliScriptPath'
	| 'timeoutMs'
	| 'idle'
	| 'onProgress'
	| 'onProcessStarted'
	| 'requireProcessExit'
	| 'maestroPMaxWaitSeconds'
	| 'images'
	| 'disableRefusalFallback'
	| 'onTurnRefusal'
> & {
	deadlineAt?: number;
	/** The image files written for this attempt; `spawnAgentOnce` removes them when it ends. */
	imageTempFiles?: string[];
};

/** Derive an action only from known tool names and narrow public metadata fields. */
function publicToolSummary(tool: string, input: unknown): string | undefined {
	const data =
		input && typeof input === 'object' && !Array.isArray(input)
			? (input as Record<string, unknown>)
			: undefined;
	const fileName = (value: unknown): string | undefined => {
		if (typeof value !== 'string' || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) return;
		const name = value.replace(/\\/g, '/').split('/').pop();
		return name &&
			name !== '.' &&
			name !== '..' &&
			name.length <= 80 &&
			!redactSecrets(name).redacted &&
			/^[\p{L}\p{N}._ -]+$/u.test(name)
			? name
			: undefined;
	};
	const targetName = (value: unknown): string | undefined =>
		typeof value === 'string' &&
		!/[\x00-\x1f\x7f]/.test(value) &&
		/^[A-Za-z][A-Za-z0-9_.-]{0,47}$/.test(value) &&
		!redactSecrets(value).redacted
			? value
			: undefined;

	// These labels cross the plugin boundary. Recognize a whole simple command,
	// never a substring of a pipeline, script, arbitrary argument or description.
	const readSummary = (value: unknown): string => {
		const name = fileName(value);
		if (name === 'SKILL.md' && typeof value === 'string' && /(?:^|[/\\])skills[/\\]/.test(value)) {
			const skill = targetName(value.replace(/\\/g, '/').split('/').at(-2));
			if (skill) return `Reading skill ${skill}`;
		}
		return name ? `Reading file ${name}` : 'Reading file';
	};
	const shellSummary = (value: unknown): string => {
		const fallback = 'Running shell command';
		if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value))
			return fallback;
		// Only a single unquoted path or narrowly quoted glob is admitted. Shell
		// metacharacters, additional statements and environment prefixes fail closed.
		const read =
			/^(?:cat|head|tail) (?<separator>-- )?(?<file>[A-Za-z0-9_./-]+)$/.exec(value) ??
			/^sed -n '[0-9]+(?:,[0-9]+)?p' (?<file>[A-Za-z0-9_./-]+)$/.exec(value);
		if (read) {
			const file = read.groups?.file;
			if (!file || (file.startsWith('-') && !read.groups?.separator)) return fallback;
			return readSummary(file);
		}
		const files =
			/^rg --files(?: -g (?:'([A-Za-z0-9_.*?/-]+)'|"([A-Za-z0-9_.*?/-]+)"|([A-Za-z0-9_.*?/-]+)))?$/.exec(
				value
			);
		if (files) {
			const glob = files[1] ?? files[2] ?? files[3];
			const name = glob ? fileName(glob.replace(/[?*]/g, 'x')) : undefined;
			// Check the text we publish: replacing a wildcard may remove a secret's
			// word boundary and make the filename validation miss it.
			return name && glob.length <= 80 && !redactSecrets(glob).redacted
				? `Searching files for ${glob.split('/').pop()}`
				: 'Searching files';
		}
		const known: Record<string, string> = {
			'git status': 'inspect repository status',
			'git status --short': 'inspect repository status',
			'git diff --stat': 'inspect changed files',
			'git diff --name-only': 'inspect changed files',
			pwd: 'inspect the working directory',
			'npm test': 'run tests',
			'npm run lint': 'run lint checks',
			'npm run build:main': 'build the main process',
		};
		return Object.prototype.hasOwnProperty.call(known, value)
			? `${fallback} to ${known[value]}`
			: fallback;
	};

	if (tool === 'functions.exec') {
		// The wrapper's JavaScript is untrusted. Recognize only a tool identifier;
		// never copy the code, nested arguments, or shell text into progress.
		const code = typeof input === 'string' ? input : data?.code;
		if (typeof code !== 'string' || code.length > 64_000) return;
		// JSON-only single-call wrappers may reuse the same admission above. Never
		// evaluate JavaScript or infer an action from code that merely mentions it.
		const single = /^\s*await tools\.exec_command\((\{[\s\S]*\})\);?\s*$/.exec(code);
		if (single) {
			try {
				const args: unknown = JSON.parse(single[1]);
				if (args && typeof args === 'object' && !Array.isArray(args)) {
					return shellSummary((args as Record<string, unknown>).cmd);
				}
			} catch {
				// Non-JSON JavaScript stays generic; the wrapper is never executed here.
			}
		}
		const shellCalls = (code.match(/\btools\.exec_command\s*\(/g) ?? []).length;
		if (shellCalls) return shellCalls === 1 ? 'Running shell command' : 'Running shell commands';
		return;
	}
	if (
		[
			'Bash',
			'bash',
			'Shell',
			'shell',
			'shell_command',
			'functions.shell_command',
			'functions.exec_command',
			'exec_command',
		].includes(tool)
	) {
		return shellSummary(data?.cmd ?? data?.command);
	}
	if (['Read', 'read_file', 'functions.read_file', 'fs.read'].includes(tool)) {
		return readSummary(data?.file_path ?? data?.path);
	}
	if (
		['Write', 'Edit', 'MultiEdit', 'write_file', 'functions.apply_patch', 'fs.write'].includes(tool)
	) {
		const name = fileName(data?.file_path ?? data?.path);
		return name ? `Editing file ${name}` : 'Editing files';
	}
	if (
		['Task', 'functions.collaboration.spawn_agent', 'agents.dispatch', 'agents.send'].includes(tool)
	) {
		const name = targetName(data?.subagent_type ?? data?.task_name ?? data?.agentId);
		return name ? `Dispatching to agent ${name}` : 'Dispatching to agent';
	}
	if (['Skill', 'skill', 'skills.read'].includes(tool)) {
		const name = targetName(data?.skill ?? data?.name);
		return name ? `Reading skill ${name}` : 'Reading skill';
	}
	if (['Grep', 'Glob'].includes(tool)) {
		// Grep's content pattern is private; only an explicit filename glob is public.
		const value = tool === 'Glob' ? data?.pattern : data?.glob;
		const glob =
			typeof value === 'string' &&
			value.length <= 80 &&
			!/[\x00-\x1f\x7f]/.test(value) &&
			!redactSecrets(value).redacted &&
			/^[A-Za-z0-9_.*?/-]+$/.test(value)
				? value.split('/').pop()
				: undefined;
		return glob && glob !== '.' && glob !== '..'
			? `Searching files for ${glob}`
			: 'Searching files';
	}
	if (tool === 'functions.web__run') return 'Searching';
	return;
}

/** Emit only public, bounded fields; never pass parser raw/tool state downstream. */
function emitAgentProgress(
	callback: SpawnAgentOptions['onProgress'],
	event: AgentSendProgressEvent
): void {
	if (!callback) return;
	try {
		callback(event);
	} catch {
		// A consumer callback cannot change the provider run's result.
	}
}

function sanitizeToolName(name: unknown): string {
	return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(name) ? name : 'Tool';
}

/** Bounded tool-invocation tracker shared by Claude and JSON-line spawners. */
function createToolProgressTracker(onProgress: SpawnAgentOptions['onProgress']) {
	const active = new Map<string, { tool: string; summary?: string }>();
	const record = (id: string, entry: { tool: string; summary?: string }): void => {
		active.set(id, entry);
		if (active.size > 128) {
			const oldest = active.keys().next().value;
			if (oldest) active.delete(oldest);
		}
	};
	return {
		start(name: unknown, id: unknown, input: unknown): void {
			const tool = sanitizeToolName(name);
			const summary = publicToolSummary(tool, input);
			if (typeof id === 'string' && id.length <= 128) record(id, { tool, summary });
			emitAgentProgress(onProgress, {
				type: 'tool',
				tool,
				status: 'started',
				...(summary ? { summary } : {}),
				at: new Date().toISOString(),
			});
		},
		finish(name: unknown, id: unknown, status: 'completed' | 'failed'): void {
			const invocation = typeof id === 'string' ? active.get(id) : undefined;
			if (typeof id === 'string') active.delete(id);
			const tool = invocation?.tool ?? sanitizeToolName(name);
			emitAgentProgress(onProgress, {
				type: 'tool',
				tool,
				status,
				...(invocation?.summary ? { summary: invocation.summary } : {}),
				at: new Date().toISOString(),
			});
		},
	};
}

/** Convert ClaudeOutputParser's `ParsedEvent['usage']` to the CLI's `UsageStats` shape. */
function claudeParsedUsageToStats(usage: NonNullable<ParsedEvent['usage']>): UsageStats {
	return {
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cacheReadInputTokens: usage.cacheReadTokens ?? 0,
		cacheCreationInputTokens: usage.cacheCreationTokens ?? 0,
		totalCostUsd: usage.costUsd ?? 0,
		contextWindow: usage.contextWindow ?? 0,
		...(usage.contextWindowReported ? { contextWindowResolved: true } : {}),
		...(usage.absoluteUsage ? { absoluteUsage: usage.absoluteUsage } : {}),
	};
}

/** Verified local MCP strategies need no config files. The server spec carries
 * only a path to the owner-only run proof, never the proof bytes. */
function localPluginMcp(
	toolType: ToolType,
	overrides: SpawnOverrides
): { args: string[]; env: Record<string, string> } {
	const cap = MCP_CONFIG_BY_AGENT[toolType];
	if (!cap?.verified || !overrides.pluginRunProofFile || !overrides.mcpCliScriptPath)
		return { args: [], env: {} };
	const injection = buildMcpInjection(
		cap,
		{
			command: process.execPath,
			args: [overrides.mcpCliScriptPath, 'mcp', 'serve'],
			env: {
				ELECTRON_RUN_AS_NODE: '1',
				MAESTRO_PLUGIN_RUN_TOKEN_FILE: overrides.pluginRunProofFile,
				...(process.env.MAESTRO_USER_DATA
					? { MAESTRO_USER_DATA: process.env.MAESTRO_USER_DATA }
					: {}),
				...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
			},
		},
		{ tmpDir: os.tmpdir(), join: path.join }
	);
	if (injection.files.length) return { args: [], env: {} };
	return { args: injection.globalArgs, env: injection.env };
}

/** How long a prompt file delivered on Windows (`promptFileArgs`) may live. */
const PROMPT_FILE_CLEANUP_MS = 30_000;

/**
 * System prompt files this CLI process wrote and has not removed yet. A CLI run
 * usually ends before the lifetime timer fires, so one exit hook removes them.
 */
const liveSystemPromptFiles = new Set<string>();

function trackSystemPromptFile(tempFile: string): void {
	if (liveSystemPromptFiles.size === 0) process.once('exit', removeLiveSystemPromptFiles);
	liveSystemPromptFiles.add(tempFile);
	const timer = setTimeout(() => removeSystemPromptFile(tempFile), SYSTEM_PROMPT_TEMP_FILE_TTL_MS);
	// The timer must not keep the CLI alive after the agent has answered.
	timer.unref?.();
}

function removeSystemPromptFile(tempFile: string): void {
	liveSystemPromptFiles.delete(tempFile);
	if (liveSystemPromptFiles.size === 0) process.off('exit', removeLiveSystemPromptFiles);
	try {
		fs.unlinkSync(tempFile);
	} catch (unlinkErr) {
		// ENOENT: the OS already cleaned tmpdir. Anything else is worth a line.
		if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
			console.error(
				`[maestro-cli] system prompt tempfile cleanup failed (${String(unlinkErr)}) at ${tempFile}`
			);
		}
	}
}

function removeLiveSystemPromptFiles(): void {
	for (const tempFile of [...liveSystemPromptFiles]) removeSystemPromptFile(tempFile);
}

/**
 * Prompts longer than this go through a file on Windows for agents that
 * declare `promptFileArgs` (omp's `@path`). Same threshold as the desktop's
 * `ChildProcessSpawner`: agents without a native system-prompt flag get the
 * instructions embedded in the user message, which alone can exceed
 * CreateProcess's ~32K argv cap and fail the spawn with ENAMETOOLONG.
 */
const PROMPT_FILE_THRESHOLD_CHARS = 24_000;

/**
 * Write a long prompt to a unique, exclusive temp file and return its file-delivery
 * args, or null when the agent cannot take a file, the platform does not
 * need it, or the write fails (the caller then delivers inline as before).
 * The child lifecycle removes the file; an unref'd timer is a fallback.
 */
function buildPromptFileArgs(
	def: AgentDefinition | undefined,
	prompt: string,
	isSshSession: boolean
): { args: string[]; cleanup: () => void } | null {
	if (!isWindows() || isSshSession || !def?.promptFileArgs) return null;
	if (prompt.length <= PROMPT_FILE_THRESHOLD_CHARS) return null;
	let tempFile: string;
	for (;;) {
		tempFile = path.join(
			os.tmpdir(),
			`maestro-prompt-${Date.now()}-${process.pid}-${randomUUID()}.md`
		);
		try {
			fs.writeFileSync(tempFile, prompt, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
			break;
		} catch (writeErr) {
			if ((writeErr as NodeJS.ErrnoException).code === 'EEXIST') continue;
			const reason = writeErr instanceof Error ? writeErr.message : String(writeErr);
			console.error(
				`[maestro-cli] prompt tempfile write failed (${reason}); delivering the prompt inline`
			);
			return null;
		}
	}
	let cleaned = false;
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		clearTimeout(cleanupTimer);
		try {
			fs.unlinkSync(tempFile);
		} catch (unlinkErr) {
			if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
				console.error(
					`[maestro-cli] prompt temp file cleanup failed (${String(unlinkErr)}): ${tempFile}`
				);
			}
		}
	};
	const cleanupTimer = setTimeout(cleanup, PROMPT_FILE_CLEANUP_MS);
	cleanupTimer.unref?.();
	return { args: def.promptFileArgs(tempFile), cleanup };
}

/**
 * Resolve agent-level + session-level overrides and produce final args plus
 * the user-configured customEnvVars. Mirrors what the desktop process handler
 * does in `applyAgentConfigOverrides()` so CLI-spawned agents honor the same
 * custom model / effort / args / env vars as the desktop app.
 *
 * Note: `applyAgentConfigOverrides().effectiveCustomEnvVars` folds agent
 * `defaultEnvVars` into its return value. We deliberately strip that here -
 * defaults are layered separately by `applyEnvLayers()` and
 * `buildSshEnvForRemote()` with "shell wins" semantics, and treating them as
 * user overrides would clobber explicit shell env.
 */
async function resolveAgentOverrides(
	toolType: ToolType,
	def: ReturnType<typeof getAgentDefinition>,
	baseArgs: string[],
	overrides: SpawnOverrides,
	readOnlyMode: boolean | undefined,
	remote: boolean,
	/** The binary the turn runs. It decides how, and whether, an OpenCode effort is sent. */
	command: string
): Promise<{
	args: string[];
	userCustomEnvVars?: Record<string, string>;
	agentCustomEnvVars?: Record<string, string>;
}> {
	const agentConfigValues = overrides.agentConfigValues ?? readAgentConfig(toolType);
	const result = applyAgentConfigOverrides(
		def ?? null,
		baseArgs,
		await withEffortSupport(
			toolType,
			{ command, remote },
			{
				agentConfigValues,
				sessionCustomModel: overrides.customModel,
				sessionCustomEffort: overrides.customEffort,
				sessionCustomArgs: overrides.customArgs,
				sessionCustomEnvVars: overrides.customEnvVars,
				sessionCyberAccessProgram: overrides.cyberAccessProgram,
				readOnlyMode,
				inheritedEnv: inheritedSpawnEnv({
					remote,
					globalShellEnvVars: remote ? undefined : overrides.globalEnvVars,
				}),
			}
		)
	);
	const agentCustomEnvVars = agentConfigValues.customEnvVars as Record<string, string> | undefined;
	const userCustomEnvVars = overrides.customEnvVars ?? agentCustomEnvVars;
	return { args: result.args, userCustomEnvVars, agentCustomEnvVars };
}

/**
 * Plan a CLI agent launch with the shared `buildAgentLaunchPlan`, as the `cli`
 * surface: provider defaults fill only what the shell has not set, so a value
 * exported in the shell that runs the command survives; the user's own vars
 * override it; explicit file delivery takes priority over legacy argv. The
 * CLI's own inputs: SSH remotes read from disk, and batch-mode vars always on
 * (every CLI spawn is a batch spawn). A desktop-backed local turn with live
 * global settings uses the canonical desktop environment rules, including
 * blank-value unsets; its prompt delivery and standalone CLI behavior remain unchanged.
 */
function planCliLaunch(
	toolType: ToolType,
	def: ReturnType<typeof getAgentDefinition>,
	input: {
		command: string;
		args: string[];
		cwd: string;
		prompt: string;
		promptFileDestination?: PromptFileDestination;
		readOnlyMode?: boolean;
		additionalDirectories?: AdditionalDirectory[];
		agentCustomEnvVars?: Record<string, string>;
		globalEnvVars?: Record<string, string>;
		sessionCustomEnvVars?: Record<string, string>;
		isResuming: boolean;
		querySource?: SpawnOverrides['querySource'];
		consultChain?: SpawnOverrides['consultChain'];
		disableRefusalFallback?: boolean;
		sshRemoteConfig?: AgentSshRemoteConfig;
		gatewayUrl?: string;
		runOn?: ResolvedRunOn;
		requiredSecrets?: string[];
		projectKnowledge?: ProjectKnowledge;
	}
): AgentLaunchPlanResult {
	const result = buildAgentLaunchPlan({
		surface: 'cli',
		agent: def ? { ...def, capabilities: getAgentCapabilities(toolType) } : null,
		command: input.command,
		// A Windows `.cmd` shim (codex.cmd, claude.cmd from npm) only starts
		// through cmd.exe, which caps the whole command line at 8191 characters
		// and ends it at a line break. The CreateProcess check in the launch plan
		// allows 30,000, so a long prompt passed it and failed the spawn with
		// ENAMETOOLONG (#1971). Send it over stdin instead, as Cue and the CLI
		// session turn do, for a provider that reads it there.
		cmdShellLaunch: isWindows() && windowsShellReason(input.command).reason !== null,
		args: input.args,
		cwd: input.cwd,
		prompt: input.prompt,
		promptFileDestination: input.promptFileDestination,
		// The environment itself is rebuilt below; the plan reads these only to
		// settle a provider default the user turned off globally.
		globalShellEnvVars: input.sshRemoteConfig?.enabled ? undefined : input.globalEnvVars,
		agentCustomEnvVars: input.agentCustomEnvVars,
		sessionCustomEnvVars: input.sessionCustomEnvVars,
		readOnlyMode: input.readOnlyMode,
		additionalDirectories: input.additionalDirectories,
		batchMode: true,
		isResuming: input.isResuming,
		querySource: input.querySource,
		disableRefusalFallback: input.disableRefusalFallback,
		// Stated over the inherited environment, and carried to an SSH remote,
		// which inherits nothing from this process.
		maestroEnvVars: input.consultChain ? buildConsultChainEnv(input.consultChain) : undefined,
		gateway: { toolType, url: input.gatewayUrl },
		runOn: input.runOn,
		sshRemoteConfig: input.sshRemoteConfig,
		sshStore: { getSshRemotes: () => readSshRemotes() },
		requiredSecrets: input.requiredSecrets,
		projectKnowledge: input.projectKnowledge,
	});
	// Names only, on stderr: stdout is the command's result. The turn still
	// runs, and the agent reports its own auth error if it needed the secret.
	if (result.ok) {
		const warning = describeUndeliveredSecrets(def?.name ?? toolType, result.plan.secrets);
		if (warning) console.error(`[maestro-cli] ${warning}`);
	}
	// Desktop-backed local turns use the same blank-unset, path expansion and
	// environment layering as desktop spawns. The prompt still follows the CLI
	// wire format, and standalone/remote launches keep their existing rules.
	if (result.ok && result.plan.target.kind === 'local' && input.globalEnvVars !== undefined) {
		result.plan.env = buildChildProcessEnv(
			result.plan.envVars,
			input.isResuming,
			input.globalEnvVars,
			undefined,
			input.querySource
		);
	}
	return result;
}

type LocalCliPlan = Extract<AgentLaunchPlanResult, { ok: true }>['plan'];

/**
 * Put the turn's images into a planned local launch, the way `runAgentTurn` does. A launch that
 * cannot carry every one of them is refused: an answer that never saw an image looks like one that
 * did.
 */
function planCliImages(
	toolType: ToolType,
	def: AgentDefinition | undefined,
	plan: LocalCliPlan,
	images: string[],
	tempFiles: string[]
): { ok: true; plan: LocalCliPlan } | { ok: false; error: string } {
	const capabilities = getAgentCapabilities(toolType);
	const { prompt, deliveredPrompt } = plan;
	const viaStdin = prompt.via === 'stdin';
	const refuse = (why: string) => ({
		ok: false as const,
		error: `${why} Send the message without images. Nothing was started.`,
	});
	if (plan.target.kind === 'remote') {
		return refuse('Images cannot reach an SSH remote from an unattended turn.');
	}
	const unsupported = `${def?.name ?? toolType} cannot take images in an unattended turn.`;
	if (
		!def ||
		!agentCanReadImages(capabilities) ||
		deliveredPrompt === undefined ||
		!(prompt.via === 'argv' || viaStdin)
	) {
		return refuse(unsupported);
	}
	const delivery = planImageDelivery(
		{
			args: plan.args.slice(0, plan.args.length - prompt.args.length),
			prompt: deliveredPrompt,
			images,
			capabilities,
			imageArgs: def.imageArgs,
			imagePromptBuilder: def.imagePromptBuilder,
			promptArgs: def.promptArgs,
			noPromptSeparator: def.noPromptSeparator,
			promptViaStdin: viaStdin,
		},
		(image, index) => {
			const file = writeImageTempFile(image, index);
			if (file) tempFiles.push(file);
			return file;
		}
	);
	if (delivery.via === 'none') return refuse(unsupported);
	if (delivery.via === 'stream-json') {
		return {
			ok: true,
			plan: {
				...plan,
				args: delivery.args,
				stdin: buildStreamJsonMessage(deliveredPrompt, images) + '\n',
			},
		};
	}
	if (delivery.dropped > 0) return refuse('An attached image could not be read.');
	return {
		ok: true,
		plan: viaStdin
			? {
					...plan,
					// The provider's stdin flags stay last, behind the image arguments.
					args: [...delivery.args, ...prompt.args],
					stdin: encodeStdinPrompt(def, delivery.prompt),
				}
			: { ...plan, args: delivery.args },
	};
}

/**
 * Decide how this turn's system prompt travels, with the rule desktop chat
 * uses (`resolveSystemPromptDelivery`): a temp file every turn for a provider that
 * takes one (the inline flag over SSH), otherwise embedded in the first turn
 * and skipped on resume.
 */
function cliSystemPromptDelivery(
	toolType: ToolType,
	systemPrompt: string | undefined,
	prompt: string,
	isResume: boolean,
	sshRemoteConfig: AgentSshRemoteConfig | undefined
): SystemPromptDelivery {
	return resolveSystemPromptDelivery({
		systemPrompt,
		supportsAppendSystemPrompt: hasCapability(toolType, 'supportsAppendSystemPrompt'),
		sshRemote: !!sshRemoteConfig?.enabled,
		isResume,
		hasUserPrompt: !!prompt,
	});
}

/** The user prompt after the system prompt, when it rides in the prompt, is folded in. */
function promptWithSystemPrompt(
	delivery: SystemPromptDelivery,
	systemPrompt: string | undefined,
	prompt: string
): string {
	if (!systemPrompt) return prompt;
	if (delivery.via === 'embed') return embedSystemPromptInPrompt(systemPrompt, prompt);
	if (delivery.via === 'as-prompt') return systemPrompt;
	return prompt;
}

/**
 * The args that carry the system prompt for a `flag` or `file` delivery; none
 * for any other. For `file` the prompt is written to an owner-only temp file and
 * passed via `--append-system-prompt-file`, which keeps it off the command line.
 * The file goes when this CLI process exits, or after its lifetime in a long run.
 */
function buildAppendSystemPromptArgs(
	delivery: SystemPromptDelivery,
	content: string | undefined,
	sessionTag: string
): string[] {
	if (!content || (delivery.via !== 'flag' && delivery.via !== 'file')) return [];
	if (delivery.via === 'file') {
		// `systemPromptTempFileName` reduces the tag to a safe slug, so a hostile
		// session id cannot point the write outside `os.tmpdir()`.
		const tempFile = path.join(os.tmpdir(), systemPromptTempFileName(sessionTag));
		try {
			// Owner-only and never over an existing path: the prompt carries the
			// user's own context.
			fs.writeFileSync(tempFile, content, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
		} catch (writeErr) {
			// If we can't write the temp file, fall back to inline. The agent
			// may truncate on Windows cmdline limits, but that's better than
			// silently dropping the prompt. Log so the user can spot the
			// downgrade - CLI has no Sentry pipeline, so stderr is the visibility
			// surface available here.
			const reason = writeErr instanceof Error ? writeErr.message : String(writeErr);
			console.error(
				`[maestro-cli] system prompt tempfile write failed (${reason}); falling back to inline --append-system-prompt`
			);
			return ['--append-system-prompt', content];
		}
		trackSystemPromptFile(tempFile);
		return ['--append-system-prompt-file', tempFile];
	}
	return ['--append-system-prompt', content];
}

// Claude Code arguments for batch mode (stream-json format)
const CLAUDE_ARGS = ['--print', '--verbose', '--output-format', 'stream-json'];

// Permission bypass arg for Claude - skipped in read-only mode
const CLAUDE_YOLO_ARGS = ['--dangerously-skip-permissions'];

// Cached paths per agent type (resolved once at startup)
const cachedPaths: Map<string, string> = new Map();

// Result from spawning an agent
export interface AgentResult {
	success: boolean;
	response?: string;
	agentSessionId?: string;
	usageStats?: UsageStats;
	/**
	 * The model the provider reported the turn ran on (`ParsedEvent.servedModel`).
	 * `maestro-cli send --model auto` reads it back as what the turn ran on.
	 */
	servedModel?: string;
	/** Whether the turn ran a tool. Absent when no provider process ran to its end. */
	usedTools?: boolean;
	error?: string;
	/**
	 * The classified provider failure (auth, rate limit, quota, context, model,
	 * network) behind a failed turn, so the Auto Run engine can pause on it and
	 * tell a limit from a crash. Set only for Grok today (`grokCliFailure`).
	 */
	agentError?: AgentError;
	/**
	 * How the turn ended, from the shared `resolveTurnOutcome`. `success` is
	 * derived from it (`completed` and `completed-with-warning` succeed), so
	 * existing callers keep working; a caller that needs to tell a user stop
	 * from a crash reads this instead of parsing `error`.
	 */
	outcome?: TurnOutcome;
}

// Detection result
export interface DetectResult {
	available: boolean;
	path?: string;
	source?: 'settings' | 'path';
}

/**
 * Resolve a configured executable path, including known rotating install locations.
 */
async function resolveExecutablePath(filePath: string): Promise<string | undefined> {
	const detection = await checkCustomPath(filePath);
	return detection.exists ? detection.path : undefined;
}

/**
 * Detect if an agent CLI is available.
 * Checks custom path in settings first, then falls back to PATH detection.
 */
export async function detectAgent(toolType: ToolType): Promise<DetectResult> {
	const cached = cachedPaths.get(toolType);
	if (cached) {
		return { available: true, path: cached, source: 'settings' };
	}

	const def = getAgentDefinition(toolType);
	const defaultCommand = def?.binaryName || toolType;

	// 1. Check for custom path in settings
	const customPath = getAgentCustomPath(toolType);
	if (customPath) {
		const resolvedCustomPath = await resolveExecutablePath(customPath);
		if (resolvedCustomPath) {
			cachedPaths.set(toolType, resolvedCustomPath);
			return { available: true, path: resolvedCustomPath, source: 'settings' };
		}
		console.error(
			`Warning: Custom ${def?.name || toolType} path "${customPath}" is not executable, falling back to PATH detection`
		);
	}

	// 2. Fall back to the same lookup the desktop uses. It probes the known
	// install locations first, and on Windows picks the runnable .exe or .cmd
	// over the extensionless sh shim an npm install puts first on PATH, which
	// CreateProcess cannot run (#1718).
	const detection = await checkBinaryExists(defaultCommand);
	if (detection.exists && detection.path) {
		cachedPaths.set(toolType, detection.path);
		return { available: true, path: detection.path, source: 'path' };
	}

	return { available: false };
}

// Backward-compatible wrapper
export const detectClaude = () => detectAgent('claude-code');

/**
 * Get the resolved command/path for spawning an agent.
 * Uses cached path from detectAgent() or falls back to the agent's binaryName.
 */
export function getAgentCommand(toolType: ToolType): string {
	const cached = cachedPaths.get(toolType);
	if (cached) return cached;
	const def = getAgentDefinition(toolType);
	return def?.binaryName || toolType;
}

/**
 * Resolve the command a LOCAL spawn should exec, warming the detection cache
 * when it is cold.
 *
 * `getAgentCommand()` answers from that cache and falls back to the bare
 * `binaryName` when nothing has populated it - which is every spawn that did
 * not run `detectAgent()` first, i.e. every playbook (`batch-processor.ts`),
 * every goal run (`goal-runner.ts`), and every `maestro-cli send`. A bare name
 * costs two things. The user's configured custom path is silently ignored,
 * because `detectAgent()` is the ONLY reader of `getAgentCustomPath()` - so a
 * CLI run executed whatever `claude` PATH happened to offer while the desktop
 * ran the binary the user pointed at. And on Windows `spawn('claude')` finds
 * nothing at all: CreateProcess does not apply PATHEXT the way a shell does, so
 * an agent installed as an npm `.cmd` shim never resolves (#1608).
 *
 * Resolve here rather than at each call site: a resolution the spawner performs
 * itself cannot be forgotten by the next caller that lands.
 *
 * Detection that comes up empty falls back to the bare name, which is exactly
 * today's behavior - a machine where `which`/`where` fails must still get its
 * spawn attempted (and its real error) rather than being refused here.
 *
 * SSH spawns deliberately do NOT come through here: the remote host resolves
 * the command through its own login-shell PATH, and a path resolved on THIS
 * machine names nothing over there.
 */
export async function resolveLocalAgentCommand(toolType: ToolType): Promise<string> {
	const detection = await detectAgent(toolType);
	return detection.available && detection.path ? detection.path : getAgentCommand(toolType);
}

/**
 * The local binary for an agent that names its OWN custom path: that path when
 * it is executable, else the provider's path or detection (`resolveLocalAgentCommand`),
 * with a warning. The same order a desktop tab spawn and a Cue run use.
 */
async function resolveSessionAgentCommand(
	toolType: ToolType,
	sessionCustomPath: string
): Promise<string> {
	const fallback = () => resolveLocalAgentCommand(toolType);
	const resolved = await resolveAgentBinary({
		sessionCustomPath,
		sshEnabled: false,
		getDetectedPath: fallback,
		onWarn: (message) => console.error(`Warning: ${message}`),
	});
	return resolved ?? (await fallback());
}

// Backward-compatible wrapper
export const getClaudeCommand = () => getAgentCommand('claude-code');

/**
 * Providers only pattern-match stdout inside `detectErrorFromExit`, so a
 * bounded tail is enough and keeps a chatty multi-hour agent from growing an
 * unbounded string in the CLI process.
 */
const STDOUT_TAIL_LIMIT = 256 * 1024;

/**
 * Cap on the line reader's unparsed remainder. A provider that emits a very
 * long unterminated line would otherwise grow the buffer for the life of the
 * process; past this the stuck remainder is dropped and framing resumes at the
 * next complete line.
 *
 * 1 MB matches `MAX_COPILOT_JSON_BUFFER_LENGTH`, the desktop handler's cap for
 * the same job. Deliberately NOT `STDOUT_TAIL_LIMIT` (256 KB): that bounds an
 * error excerpt, and a single legitimate stream-json line carrying a large tool
 * result can exceed it, which would drop real output rather than a stuck buffer.
 */
const MAX_LINE_BUFFER_LENGTH = 1024 * 1024;

/**
 * Say so when the cap above discards a stuck remainder. The drop is deliberate,
 * but it is still output the user will not see, and silent truncation is worse
 * than a visible one: the desktop handler logs the same event.
 */
function warnOversizedLineBuffer(droppedLength: number): void {
	console.error(
		`[maestro-cli] Dropped ${droppedLength} bytes of unparsed agent output: no complete line arrived within ${MAX_LINE_BUFFER_LENGTH} bytes.`
	);
}

type TurnExit = Awaited<ReturnType<typeof startTurn>['done']>;

function cliTurnOptions(signal: AbortSignal | undefined): StartTurnOptions {
	return {
		stopGraceMs: BACKGROUND_STOP_GRACE_MS,
		signal,
		maxLineLength: MAX_LINE_BUFFER_LENGTH,
		stdoutTailLimit: STDOUT_TAIL_LIMIT,
		stderrTailLimit: DEFAULT_STDERR_TAIL_LIMIT,
		label: 'cli',
	};
}

/**
 * Shared supervised CLI turn runner used by both Claude (`stream-json`) and
 * JSON-line providers. Owns deadline/abort preflight, `startTurn`, optional
 * remote turn guard, `superviseAgentProcess`, WakaTime heartbeats, forced-stop
 * racing, and spawn-error reporting.
 */
async function runSupervisedCliTurn(config: {
	toolType: ToolType;
	spec: TurnProcessSpec;
	parser: AgentOutputParser;
	overrides: SpawnOverrides;
	cwd: string;
	isSsh: boolean;
	hasPromptArtifact?: boolean;
	startupMs?: number;
	remoteGuard?: {
		remoteControl: typeof import('../../shared/maestro-lib/control/turn-guard');
		remote: import('../../shared/maestro-lib/control/turn-guard').RemoteAgentTarget;
		sessionId: string;
	};
	onEvent: (
		event: ParsedEvent,
		state: { stopped: boolean; observe: (e: ParsedEvent) => void }
	) => void;
	formatSpawnError: (error: Error) => string;
	getStopSnapshot: () => {
		agentSessionId?: string;
		usageStats?: UsageStats;
		servedModel?: string;
	};
	finalize: (exit: TurnExit) => AgentResult;
}): Promise<AgentResult> {
	const { overrides, hasPromptArtifact } = config;
	if (overrides.signal?.aborted) return interruptedResult();
	if (overrides.deadlineAt !== undefined && Date.now() >= overrides.deadlineAt) {
		return spawnFailureResult('Agent run stopped: absolute runtime ceiling exceeded');
	}

	// Beat WakaTime for the life of the run. CLI-spawned agents never reach the
	// desktop's ProcessManager listener, so without this their time goes unrecorded.
	const wakaHeartbeat = buildCliWakaTimeHeartbeat(`cli:${config.cwd}`, config.cwd, config.isSsh);

	let stopped = false;
	let stopReason: string | undefined;
	let turn: ReturnType<typeof startTurn>;
	try {
		turn = startTurn(
			config.spec,
			{
				onStarted: overrides.onProcessStarted,
				onStdout: () => wakaHeartbeat?.(),
				onEvent: (event) =>
					config.onEvent(event, {
						stopped: stopped || !!overrides.signal?.aborted,
						observe: (e) => supervision.observe(e),
					}),
				onOversizedLine: warnOversizedLineBuffer,
			},
			{ ...cliTurnOptions(hasPromptArtifact ? overrides.signal : undefined), parser: config.parser }
		);
	} catch (error) {
		if (hasPromptArtifact) {
			return overrides.signal?.aborted
				? interruptedResult()
				: spawnFailureResult('Could not start the private prompt-file turn.');
		}
		throw error;
	}

	const guarded = config.remoteGuard?.remoteControl.guardTurn(turn, {
		sessionId: config.remoteGuard.sessionId,
		graceMs: BACKGROUND_STOP_GRACE_MS,
		remote: config.remoteGuard.remote,
	});
	let forcedStop!: () => void;
	const forced = new Promise<undefined>((resolve) => {
		forcedStop = () => resolve(undefined);
	});
	const supervision = superviseAgentProcess(turn.child, {
		timeoutMs:
			overrides.deadlineAt === undefined
				? overrides.timeoutMs
				: Math.max(1, overrides.deadlineAt - Date.now()),
		idle: overrides.idle,
		usageReporting: usageReportingFor(config.toolType),
		onStatus: (text) =>
			emitAgentProgress(overrides.onProgress, {
				type: 'activity',
				text,
				at: new Date().toISOString(),
			}),
		signal: overrides.signal,
		startupMs: config.startupMs,
		onStop: (reason) => {
			stopped = true;
			stopReason = reason;
			guarded?.terminateNow();
		},
		onForcedStop: forcedStop,
	});

	const exit = await Promise.race([turn.done, forced]);
	if (overrides.requireProcessExit) await supervision.processExited;
	stopped = true;
	supervision.dispose();
	if (stopReason) {
		const snap = config.getStopSnapshot();
		return {
			...(overrides.signal?.aborted ? interruptedResult() : spawnFailureResult(stopReason)),
			error: stopReason,
			agentSessionId: snap.agentSessionId,
			usageStats: snap.usageStats,
			...(snap.servedModel ? { servedModel: snap.servedModel } : {}),
		};
	}
	if (!exit) return interruptedResult();
	if (exit.spawnError) {
		return spawnFailureResult(config.formatSpawnError(exit.spawnError));
	}
	return config.finalize(exit);
}

/** Shared pre-spawn arg/env/command/launch-plan preparation for CLI turns. */
async function prepareCliLaunch(input: {
	toolType: ToolType;
	def: AgentDefinition | undefined;
	preOverrideArgs: string[];
	cwd: string;
	prompt: string;
	isResume: boolean;
	agentSessionId?: string;
	readOnlyMode?: boolean;
	sshRemoteConfig?: AgentSshRemoteConfig;
	overrides: SpawnOverrides;
	embedSystemPrompt: boolean;
}): Promise<
	| { ok: false; result: AgentResult }
	| {
			ok: true;
			plan: Extract<AgentLaunchPlanResult, { ok: true }>['plan'];
			baseArgs: string[];
			effectivePrompt: string;
			agentCommand: string;
			userCustomEnvVars?: Record<string, string>;
	  }
> {
	const {
		toolType,
		def,
		preOverrideArgs,
		cwd,
		prompt,
		isResume,
		agentSessionId,
		readOnlyMode,
		sshRemoteConfig,
		overrides,
	} = input;
	const sshEnabled = !!sshRemoteConfig?.enabled;
	const agentCommand = sshEnabled
		? getAgentCommand(toolType)
		: (overrides.agentCommand ?? (await resolveLocalAgentCommand(toolType)));
	const {
		args: resolvedArgs,
		userCustomEnvVars,
		agentCustomEnvVars,
	} = await resolveAgentOverrides(
		toolType,
		def,
		preOverrideArgs,
		overrides,
		readOnlyMode,
		sshEnabled,
		agentCommand
	);

	const systemPromptDelivery = cliSystemPromptDelivery(
		toolType,
		overrides.appendSystemPrompt,
		prompt,
		isResume,
		sshRemoteConfig
	);
	let baseArgs = [
		...resolvedArgs,
		...buildAppendSystemPromptArgs(
			systemPromptDelivery,
			overrides.appendSystemPrompt,
			agentSessionId || 'fresh'
		),
	];
	const effectivePrompt = input.embedSystemPrompt
		? promptWithSystemPrompt(systemPromptDelivery, overrides.appendSystemPrompt, prompt)
		: prompt;

	if (!sshEnabled) {
		const mcp = localPluginMcp(toolType, overrides);
		baseArgs = mergeMcpInjectionArgs(MCP_CONFIG_BY_AGENT[toolType], baseArgs, mcp.args);
	}

	// The agent's model source, with its source looked up (see prepareCliRunOn).
	// One that cannot run fails the turn by name; it never runs on the
	// provider's own model instead.
	const preparedRunOn = await prepareCliRunOn({
		toolType,
		target: overrides.runOn,
		userEnvVars: userCustomEnvVars,
		sshRemoteConfig,
	});
	if (preparedRunOn.kind === 'refused') {
		return { ok: false, result: spawnFailureResult(preparedRunOn.message) };
	}

	let promptFileDestination: PromptFileDestination | undefined;
	if (def?.promptFile && sshEnabled && sshRemoteConfig?.remoteId) {
		const { newRemotePromptFileDestination } =
			await import('../../shared/maestro-lib/launch/ssh-command-builder');
		promptFileDestination = newRemotePromptFileDestination(
			sshRemoteConfig.remoteId,
			def.promptFile.format
		);
	}

	const planResult = planCliLaunch(toolType, def, {
		command: agentCommand,
		args: baseArgs,
		cwd,
		prompt: effectivePrompt,
		promptFileDestination,
		readOnlyMode,
		additionalDirectories: overrides.additionalDirectories,
		agentCustomEnvVars,
		globalEnvVars: overrides.globalEnvVars,
		sessionCustomEnvVars: overrides.customEnvVars,
		isResuming: isResume,
		querySource: overrides.querySource,
		consultChain: overrides.consultChain,
		disableRefusalFallback: overrides.disableRefusalFallback,
		sshRemoteConfig,
		gatewayUrl: overrides.gatewayUrl,
		runOn: preparedRunOn.kind === 'ready' ? preparedRunOn.runOn : undefined,
		requiredSecrets: overrides.requiredSecrets,
		projectKnowledge: overrides.projectKnowledge,
	});
	if (!planResult.ok) return { ok: false, result: spawnFailureResult(planResult.error) };
	const withImages = overrides.images?.length
		? planCliImages(
				toolType,
				def,
				planResult.plan,
				overrides.images,
				(overrides.imageTempFiles ??= [])
			)
		: planResult;
	if (!withImages.ok) return { ok: false, result: spawnFailureResult(withImages.error) };
	return {
		ok: true,
		plan: withImages.plan,
		baseArgs,
		effectivePrompt,
		agentCommand,
		userCustomEnvVars,
	};
}

/**
 * Spawn Claude Code with a prompt and return the result.
 *
 * Honors the same agent-level and session-level overrides as the desktop app:
 * custom model, effort, CLI args, env vars, and SSH remote execution.
 */
async function spawnClaudeAgent(
	cwd: string,
	prompt: string,
	agentSessionId?: string,
	readOnlyMode?: boolean,
	sshRemoteConfig?: AgentSshRemoteConfig,
	overrides: SpawnOverrides = {},
	tokenSource: ClaudeTokenSourceFields = {}
): Promise<AgentResult> {
	const def = getAgentDefinition('claude-code');
	const preOverrideArgs = [...CLAUDE_ARGS];
	if (readOnlyMode) {
		if (def?.readOnlyArgs) preOverrideArgs.push(...def.readOnlyArgs);
	} else if (overrides.permissionMode !== 'standard') {
		preOverrideArgs.push(...CLAUDE_YOLO_ARGS);
	}
	preOverrideArgs.push(...buildAdditionalDirArgs(def, overrides.additionalDirectories));
	preOverrideArgs.push(
		...(agentSessionId ? ['--resume', agentSessionId] : ['--session-id', generateUUID()])
	);

	const prepared = await prepareCliLaunch({
		toolType: 'claude-code',
		def,
		preOverrideArgs,
		cwd,
		prompt,
		isResume: !!agentSessionId,
		agentSessionId,
		readOnlyMode,
		sshRemoteConfig,
		overrides,
		embedSystemPrompt: false,
	});
	if (!prepared.ok) return prepared.result;
	const { plan, agentCommand: claudeCommand, userCustomEnvVars } = prepared;
	const sshEnabled = !!sshRemoteConfig?.enabled;

	const agentCustomPath = overrides.sessionCustomPath ?? getAgentCustomPath('claude-code');
	// An agent that runs on a source keeps to `claude --print`, the mode its
	// recipe was measured in, whatever it selected.
	const tokenMode = runOnHarnessMode(
		overrides.runOn,
		getClaudeTokenMode({
			enableMaestroP: tokenSource.enableMaestroP,
			maestroPMode: tokenSource.maestroPMode,
		}),
		'api'
	);
	const spawnDecision = resolveClaudeSpawnModeCore(
		{
			agent: def
				? {
						id: def.id,
						interactiveCommand: def.interactiveCommand,
						interactiveModeArgs: def.interactiveModeArgs,
						defaultEnvVars: def.defaultEnvVars,
					}
				: null,
			tokenMode,
			sshEnabled,
			command: claudeCommand,
			sessionCustomPath: agentCustomPath,
			sessionCustomEnvVars: userCustomEnvVars,
			maestroPPath: tokenSource.maestroPPath,
			now: new Date(),
		},
		cliSpawnCoreDeps
	);

	let spawnCommand = plan.command;
	let spawnArgs: string[] = plan.args;
	let spawnCwd = plan.cwd;
	let spawnEnv: NodeJS.ProcessEnv = plan.env ?? { ...process.env };
	let sshStdinScript: string | undefined;

	if (plan.target.kind === 'remote' && sshRemoteConfig) {
		const remoteInteractive = buildRemoteInteractiveSpawn({
			decision: spawnDecision,
			interactiveModeArgs: def?.interactiveModeArgs,
			remoteClaudeBin: spawnDecision.claudeRealBinPath,
			maxWaitSeconds: overrides.maestroPMaxWaitSeconds,
			permissionMode: overrides.permissionMode,
		});
		const remoteEnv = plan.envVars;
		const wrapped = await maybeWrapSpawnWithSsh(
			{
				command: remoteInteractive ? remoteInteractive.command : claudeCommand,
				args: remoteInteractive ? [...remoteInteractive.prependArgs, ...plan.args] : plan.args,
				cwd,
				prompt,
				customEnvVars: remoteInteractive ? { ...remoteEnv, ...remoteInteractive.env } : remoteEnv,
				agentBinaryName: remoteInteractive ? remoteInteractive.command : def?.binaryName,
				querySource: overrides.querySource,
				projectKnowledge: plan.projectKnowledge,
			},
			sshRemoteConfig
		);
		if (!wrapped.sshRemoteUsed) return sshUnresolvedFailure(sshRemoteConfig);
		({ spawnCommand, spawnArgs, spawnCwd, spawnEnv, sshStdinScript } = applySshWrapResult(wrapped));
	} else if (spawnDecision.mode === 'interactive' && spawnDecision.maestroPBinPath) {
		// Under a system `node`, applyClaudeSpawnDecision runs maestro-p under the
		// packaged app that ships it (#1770).
		const applied = applyClaudeSpawnDecision({
			decision: spawnDecision,
			interactiveModeArgs: def?.interactiveModeArgs,
			command: claudeCommand,
			args: plan.args,
			customEnvVars: {},
			maxWaitSeconds: overrides.maestroPMaxWaitSeconds,
			permissionMode: overrides.permissionMode,
		});
		spawnCommand = applied.command;
		spawnArgs = applied.args;
		spawnEnv = { ...spawnEnv, ...(applied.customEnvVars ?? {}) };
	}

	const costBaseline = agentSessionId
		? readClaudeTurnBaseline({
				resumeSessionId: agentSessionId,
				cwd,
				env: spawnEnv,
				homeDir: os.homedir(),
				remote: sshEnabled,
			})
		: null;

	const claudeParser = new ClaudeOutputParser();
	claudeParser.primeResumedSession(agentSessionId ?? '', costBaseline);

	let result: string | undefined;
	let assistantText = '';
	let sessionId: string | undefined;
	let usageStats: UsageStats | undefined;
	let resultMessageSeen = false;
	let errorText: string | undefined;
	let refusal: TurnRefusal | null = null;
	let usedTools = false;
	const toolTracker = createToolProgressTracker(overrides.onProgress);

	return runSupervisedCliTurn({
		toolType: 'claude-code',
		spec: {
			command: spawnCommand,
			args: spawnArgs,
			cwd: spawnCwd,
			env: spawnEnv,
			stdin: sshStdinScript || plan.stdin,
		},
		parser: claudeParser,
		overrides,
		cwd,
		isSsh: sshEnabled,
		onEvent: (event, { stopped, observe }) => {
			observe(event);
			if (isToolUseEvent(event)) usedTools = true;
			if (!stopped) {
				if (event.toolUseBlocks) {
					for (const block of event.toolUseBlocks) {
						toolTracker.start(block.name, block.id, block.input);
					}
				}
				if (event.type === 'tool_use') {
					const emitToolResult = (
						toolName: string | undefined,
						toolCallId: string | undefined,
						toolState: unknown
					) => {
						const state =
							toolState && typeof toolState === 'object' && 'status' in toolState
								? (toolState as { status?: unknown }).status
								: undefined;
						toolTracker.finish(toolName, toolCallId, state === 'failed' ? 'failed' : 'completed');
					};
					emitToolResult(event.toolName, event.toolCallId, event.toolState);
					for (const extra of event.toolResultBlocks ?? []) {
						emitToolResult(extra.toolName, extra.toolCallId, extra.toolState);
					}
				}
			}

			if (event.type === 'result') {
				resultMessageSeen = true;
				if (event.text && result === undefined) result = event.text;
			}
			refusal ??= claudeParser.extractRefusal(event.raw);
			if (!errorText && event.raw && !claudeParser.isProvisionalErrorNotice(event.raw)) {
				const inBand = claudeParser.detectErrorFromParsed(event.raw);
				if (inBand) errorText = inBand.message;
			}
			// Accumulate assistant text blocks from raw assistant messages as fallback
			// when `result` is empty (preserves text blocks even when thinking blocks
			// are present in the same message, and preserves newline block separators).
			const rawMsg =
				event.raw && typeof event.raw === 'object'
					? (event.raw as {
							type?: unknown;
							message?: {
								content?: string | Array<{ type?: unknown; text?: unknown }>;
							};
						})
					: undefined;
			if (rawMsg?.type === 'assistant' && rawMsg.message?.content) {
				if (typeof rawMsg.message.content === 'string') {
					if (assistantText) assistantText += '\n';
					assistantText += rawMsg.message.content;
				} else if (Array.isArray(rawMsg.message.content)) {
					for (const block of rawMsg.message.content) {
						if (block.type === 'text' && typeof block.text === 'string' && block.text) {
							if (assistantText) assistantText += '\n';
							assistantText += block.text;
						}
					}
				}
			}
			if (event.sessionId && !sessionId) sessionId = event.sessionId;
			if (event.usage) {
				usageStats = replaceUsageStats(usageStats, claudeParsedUsageToStats(event.usage));
			}
		},
		formatSpawnError: (error) => `Failed to spawn Claude: ${error.message}`,
		getStopSnapshot: () => ({ agentSessionId: sessionId, usageStats }),
		finalize: (exit) => {
			refusal ??= claudeParser.endRefusal();
			if (refusal) overrides.onTurnRefusal?.(refusal);
			return resolveCliTurnResult({
				toolType: 'claude-code',
				provider: claudeParser,
				exitCode: exit.exitCode,
				signal: exit.signal,
				interrupted: exit.interrupted,
				stderrText: exit.stderrText,
				stdoutText: exit.stdoutText,
				stdinError: exit.stdinError,
				answerText: result || assistantText || undefined,
				resultMessageSeen,
				errorText,
				agentSessionId: sessionId,
				usageStats,
				usedTools,
				strictEmptyAnswer: true,
				answerOutranksBareExit: false,
				droppedOutputBytes: exit.droppedOutputBytes,
			});
		},
	});
}

/**
 * Return an AgentResult that tells the caller the configured SSH remote
 * couldn't be resolved. Fails loudly instead of silently running locally -
 * when the user explicitly enabled SSH, they don't want their prompt leaking
 * onto the local machine if the remote is misconfigured.
 */
function sshUnresolvedFailure(sshRemoteConfig: AgentSshRemoteConfig): AgentResult {
	const remoteLabel = sshRemoteConfig.remoteId ? ` "${sshRemoteConfig.remoteId}"` : '';
	return spawnFailureResult(
		`SSH remote execution is enabled for this session but the configured ` +
			`remote${remoteLabel} could not be resolved. Check that the remote exists, ` +
			`is enabled, and that the session's remoteId points at a valid SSH remote.`
	);
}

/**
 * Apply a successful SSH wrap result to our local spawn state. The local ssh
 * client inherits process.env (for SSH_AUTH_SOCK, etc.); the remote's own
 * env vars travel inside the wrapped command or stdin script.
 */
function applySshWrapResult(wrapped: SshSpawnWrapResult): {
	spawnCommand: string;
	spawnArgs: string[];
	spawnCwd: string;
	spawnEnv: NodeJS.ProcessEnv;
	sshStdinScript: string | undefined;
} {
	return {
		spawnCommand: wrapped.command,
		spawnArgs: wrapped.args,
		spawnCwd: wrapped.cwd,
		spawnEnv: { ...process.env },
		sshStdinScript: wrapped.sshStdinScript,
	};
}

/** Select batch-mode args without carrying permission grants or duplicates into read-only. */
export function resolveCliBatchModeArgs(
	def: ReturnType<typeof getAgentDefinition>,
	readOnlyMode?: boolean,
	permissionMode?: LaunchPermissionMode
): string[] {
	if (!def?.batchModeArgs) {
		return [];
	}

	// The same rule as the desktop's `buildAgentArgs()`: these args are what bypasses approvals.
	if (permissionMode === 'standard' && !readOnlyMode && def.skipBatchModeArgsInStandardMode) {
		return [];
	}

	if (!readOnlyMode || def.readOnlyCliEnforced === false) {
		return [...def.batchModeArgs];
	}

	const excludedArgs = new Set([...(def.yoloModeArgs ?? []), ...(def.readOnlyArgs ?? [])]);
	return def.batchModeArgs.filter((arg) => !excludedArgs.has(arg));
}

/**
 * Generic spawner for agents that use JSON line output parsed via AgentOutputParser.
 * Handles Codex, OpenCode, Factory Droid, and any future agents with the same pattern.
 *
 * Honors the same agent-level and session-level overrides as the desktop app:
 * custom model, effort, CLI args, env vars, and SSH remote execution. Custom
 * binary path is applied via getAgentCommand()/detectAgent().
 */
async function spawnJsonLineAgent(
	toolType: ToolType,
	cwd: string,
	prompt: string,
	agentSessionId?: string,
	readOnlyMode?: boolean,
	sshRemoteConfig?: AgentSshRemoteConfig,
	overrides: SpawnOverrides = {}
): Promise<AgentResult> {
	const def = getAgentDefinition(toolType);
	sshRemoteConfig = sshRemoteConfig ? { ...sshRemoteConfig } : undefined;

	// Build args from agent definition (without the prompt or model/customArgs -
	// those come from applyAgentConfigOverrides via configOptions).
	const preOverrideArgs: string[] = [];

	// Codex requires `-C <dir>` as a ROOT-level global flag that MUST precede the
	// `exec` subcommand (and therefore everything after it, including
	// `resume <id>`). Placed later, Codex silently ignores it on fresh runs (#959)
	// and HARD-FAILS on resume with "unexpected argument '-C' found", which broke
	// Maestro Relay follow-up messages to Codex agents. Mirror the desktop path
	// (`src/main/utils/agent-args.ts`), which prepends workingDirArgs before the
	// batchModePrefix. See #960.
	if (toolType === 'codex' && def?.workingDirArgs) {
		preOverrideArgs.push(...def.workingDirArgs(cwd));
	}

	if (def?.batchModePrefix) preOverrideArgs.push(...def.batchModePrefix);

	preOverrideArgs.push(...resolveCliBatchModeArgs(def, readOnlyMode, overrides.permissionMode));

	if (def?.jsonOutputArgs) preOverrideArgs.push(...def.jsonOutputArgs);
	if (readOnlyMode && def?.readOnlyArgs) preOverrideArgs.push(...def.readOnlyArgs);

	// Native Additional Directories grants (e.g. `--add-dir`). Shares the exact
	// mapping the desktop uses via `buildAgentArgs`, so a CLI/playbook spawn and
	// an interactive turn hand the provider identical flags. The typed requests
	// also reach launch planning: Grok refuses unqualified native grants there
	// even though its absent builder emits no flags here.
	// Emitted BEFORE the resume selector, same as the desktop: Codex resumes with
	// a subcommand, and `codex exec resume` rejects `--add-dir` with exit 2.
	preOverrideArgs.push(...buildAdditionalDirArgs(def, overrides.additionalDirectories));

	if (agentSessionId && def?.resumeArgs) {
		preOverrideArgs.push(...def.resumeArgs(agentSessionId));
	}

	const prepared = await prepareCliLaunch({
		toolType,
		def,
		preOverrideArgs,
		cwd,
		prompt,
		isResume: !!agentSessionId,
		agentSessionId,
		readOnlyMode,
		sshRemoteConfig,
		overrides,
		embedSystemPrompt: true,
	});
	if (!prepared.ok) return prepared.result;
	const { plan, baseArgs, effectivePrompt, agentCommand } = prepared;
	const artifact = plan.prompt.via === 'file' ? plan.prompt.artifact : undefined;

	// A turn with images keeps the arguments `planCliImages` built.
	const promptFileArgs = overrides.images?.length
		? null
		: buildPromptFileArgs(def, effectivePrompt, plan.target.kind === 'remote');
	try {
		let spawnCommand = plan.command;
		let spawnArgs = promptFileArgs ? [...baseArgs, ...promptFileArgs.args] : plan.args;
		let spawnCwd = plan.cwd;
		let spawnEnv: NodeJS.ProcessEnv = plan.env ?? { ...process.env };
		let sshStdinScript: string | undefined;
		// Keep the user's own OpenCode deny rules in force (#2265): Maestro's blanket
		// auto-approve would otherwise override every deny in their opencode.json.
		// Local only: an SSH spawn's OpenCode reads the remote host's config.
		if (toolType === 'opencode' && plan.target.kind !== 'remote') {
			spawnEnv = await withOpenCodeUserDenyRules(spawnEnv, spawnCwd);
		}

		let remote: import('../../shared/maestro-lib/control/turn-guard').RemoteAgentTarget | undefined;
		let remoteControl: typeof import('../../shared/maestro-lib/control/turn-guard') | undefined;
		if (plan.target.kind === 'remote' && sshRemoteConfig) {
			try {
				const wrapped = await maybeWrapSpawnWithSsh(
					{
						command: artifact ? plan.command : agentCommand,
						args: plan.args,
						cwd,
						prompt: artifact ? undefined : effectivePrompt,
						...(artifact ? { promptArtifact: artifact } : {}),
						customEnvVars: plan.envVars,
						agentBinaryName: artifact ? plan.command : def?.binaryName,
						noPromptSeparator: !!def?.noPromptSeparator,
						promptArgs: def?.promptArgs,
						querySource: overrides.querySource,
						projectKnowledge: plan.projectKnowledge,
					},
					sshRemoteConfig,
					artifact ? plan.target.remote : undefined
				);
				if (!wrapped.sshRemoteUsed) return sshUnresolvedFailure(sshRemoteConfig);
				({ spawnCommand, spawnArgs, spawnCwd, spawnEnv, sshStdinScript } =
					applySshWrapResult(wrapped));
				if (artifact) {
					remoteControl = await import('../../shared/maestro-lib/control/turn-guard');
					const recorded = remoteControl.recordRemoteAgent({
						command: spawnCommand,
						args: spawnArgs,
						sshStdinScript,
						sessionId: agentSessionId ?? 'cli-turn',
						promptArtifactPath: artifact.path,
					});
					sshStdinScript = recorded.sshStdinScript;
					remote = recorded.remote;
				}
			} catch (error) {
				if (artifact) return spawnFailureResult('Remote prompt preparation unavailable.');
				throw error;
			}
		}

		const parser = createOutputParser(toolType);
		if (!parser) {
			return spawnFailureResult(`No parser available for agent type: ${toolType}`);
		}
		if (toolType === 'antigravity') {
			await import('../../main/parsers/antigravity-step-store');
		}

		const capture = new TurnCapture(toolType, parser, {
			classifyInBandErrors: toolType === 'grok',
		});
		const toolTracker = createToolProgressTracker(overrides.onProgress);
		let codexCandidate: string | undefined;
		let codexFinal: string | undefined;
		const codexProgressTexts = new Set<string>();
		const emitCodexInterim = (text: string): void => {
			if (codexProgressTexts.has(text)) return;
			codexProgressTexts.add(text);
			if (codexProgressTexts.size > 128)
				codexProgressTexts.delete(codexProgressTexts.values().next().value!);
			emitAgentProgress(overrides.onProgress, {
				type: 'commentary',
				text: text.slice(0, 2000),
				at: new Date().toISOString(),
			});
		};

		const spec: TurnProcessSpec =
			artifact?.owner === 'local' && plan.env !== undefined
				? turnProcessSpecFromPlan({ ...plan, env: spawnEnv })
				: {
						command: spawnCommand,
						args: spawnArgs,
						cwd: spawnCwd,
						env: spawnEnv,
						stdin: sshStdinScript || plan.stdin,
					};

		const grok = toolType === 'grok';
		return await runSupervisedCliTurn({
			toolType,
			spec,
			parser,
			overrides,
			cwd,
			isSsh: Boolean(sshRemoteConfig?.enabled),
			hasPromptArtifact: Boolean(artifact),
			startupMs: toolType === 'codex' ? CODEX_STARTUP_TIMEOUT_MS : undefined,
			remoteGuard:
				remoteControl && remote
					? { remoteControl, remote, sessionId: agentSessionId ?? 'cli-turn' }
					: undefined,
			onEvent: (event, { stopped, observe }) => {
				if (stopped) {
					capture.handleEvent({ ...event, type: 'system', text: undefined });
					return;
				}
				capture.handleEvent(event);
				observe(event);
				if (event.type === 'warning' && event.text) console.error(event.text);
				if (event.type === 'tool_use') {
					const state =
						event.toolState && typeof event.toolState === 'object' && 'status' in event.toolState
							? (event.toolState as { status?: unknown }).status
							: undefined;
					const status =
						state === 'failed' || state === 'error'
							? 'failed'
							: state === 'completed' || state === 'success'
								? 'completed'
								: 'started';
					if (status === 'started') {
						const input =
							event.toolState && typeof event.toolState === 'object' && 'input' in event.toolState
								? (event.toolState as { input?: unknown }).input
								: undefined;
						toolTracker.start(event.toolName, event.toolCallId, input);
					} else {
						toolTracker.finish(event.toolName, event.toolCallId, status);
					}
				}
				if (toolType === 'codex' && event.responsePhase === 'commentary' && event.text) {
					emitCodexInterim(event.text);
				}
				if (event.type === 'result' && event.text && toolType === 'codex') {
					if (event.responsePhase === 'final') {
						if (codexCandidate && codexCandidate !== event.text) emitCodexInterim(codexCandidate);
						codexCandidate = undefined;
						codexFinal = event.text;
					} else if (!codexFinal && event.text !== codexCandidate) {
						if (codexCandidate) emitCodexInterim(codexCandidate);
						codexCandidate = event.text;
					}
				}
			},
			formatSpawnError: (error) =>
				artifact
					? 'Could not start the private prompt-file turn.'
					: `Failed to spawn ${def?.name || toolType}: ${error.message}`,
			getStopSnapshot: () => ({
				agentSessionId: capture.sessionId,
				usageStats: capture.usage,
				servedModel: capture.servedModel,
			}),
			finalize: (exit) => {
				const result = resolveCliTurnResult({
					toolType,
					provider: parser,
					exitCode: exit.exitCode,
					signal: exit.signal,
					interrupted: exit.interrupted,
					stderrText: exit.stderrText,
					stdoutText: exit.stdoutText,
					stdinError: exit.stdinError,
					errorText:
						capture.errorText ??
						(toolType === 'codex' && exit.exitCode === 0 && !codexFinal && !codexCandidate
							? 'Agent returned no final text'
							: grok && exit.exitCode === 0 && !exit.interrupted && !capture.resultMessageSeen
								? GROK_NO_TERMINAL_MESSAGE
								: undefined),
					answerText: toolType === 'codex' ? codexFinal || codexCandidate : capture.answerText,
					resultMessageSeen: capture.resultMessageSeen,
					agentSessionId: capture.sessionId,
					usageStats: capture.usage,
					servedModel: capture.servedModel,
					usedTools: capture.usedTools,
					strictEmptyAnswer: toolType === 'codex' || overrides.timeoutMs !== undefined,
					answerOutranksBareExit: !grok || capture.resultMessageSeen,
					droppedOutputBytes: exit.droppedOutputBytes,
				});
				return grok ? grokCliFailure(result, capture, parser, exit) : result;
			},
		});
	} finally {
		promptFileArgs?.cleanup();
	}
}

/**
 * What a Grok CLI turn that wrote no native terminal record reads as. A clean
 * exit with no `end` record (an empty stdout, a stream cut before its last
 * line) is never a completed task: the shared parser says the same when it saw
 * native frames, and this covers the stream that carried none at all.
 */
const GROK_NO_TERMINAL_MESSAGE =
	'Grok exited without a native terminal record. Any response is incomplete.';

/**
 * Keep a failed Grok turn's failure actionable. The in-band error
 * envelope, or a non-zero exit's stderr, is classified by the Grok parser's
 * own pattern bank; an auth, rate-limit, quota, context, model or network
 * category is carried on `agentError` (the Auto Run engine's pause and limit
 * rules read it) and its message leads `error`, with the provider's own words
 * kept beside it. An unclassified or generic crash keeps the error it had.
 * Success and interruption pass through untouched.
 */
function grokCliFailure(
	result: AgentResult,
	capture: TurnCapture,
	parser: NonNullable<ReturnType<typeof createOutputParser>>,
	exit: { exitCode: number | null; stderrText: string }
): AgentResult {
	if (result.success || result.outcome === 'interrupted') return result;
	const classified =
		capture.inBandError ??
		(exit.exitCode !== null && exit.exitCode !== 0
			? parser.detectErrorFromExit(exit.exitCode, exit.stderrText, '')
			: null);
	if (!classified || classified.type === 'unknown' || classified.type === 'agent_crashed') {
		return result;
	}
	const detail = result.error?.trim();
	return {
		...result,
		agentError: classified,
		error:
			detail && detail !== classified.message
				? `${classified.message} (${detail})`
				: classified.message,
	};
}

/**
 * Options for spawning an agent via CLI.
 *
 * Session-level overrides take precedence over the agent-level config read
 * from `maestro-agent-configs.json`. Pass the session values directly here -
 * the spawner merges agent + session overrides via applyAgentConfigOverrides().
 */
export interface SpawnAgentOptions {
	/**
	 * Host-owned original attachments must outlive the actual child. On an
	 * unconfirmed stop, retain this call and its caller's resources until exit,
	 * close or a failed spawn is observed. Generic turns keep their bounded stop.
	 */
	requireProcessExit?: boolean;
	/** Host-only lifecycle callback; no plugin can assert its own busy state. */
	onProcessStarted?: (pid: number | undefined) => void;
	pluginRunProofFile?: string;
	mcpCliScriptPath?: string;
	timeoutMs?: number;
	/** Host-owned semantic inactivity policy; no public CLI flag. */
	idle?: Readonly<HeadlessIdleProfile>;
	onProgress?: (event: AgentSendProgressEvent) => void;
	/** Resume an existing agent session */
	agentSessionId?: string;
	/** Run in read-only/plan mode (uses centralized agent definitions for provider-specific flags) */
	readOnlyMode?: boolean;
	/** Opt into a provider-native SDK/protocol transport for this CLI turn. */
	harnessControlMode?: HarnessControlMode;
	/** Native approval behavior. Absent preserves the CLI's existing full-access behavior. */
	permissionMode?: 'full' | 'standard' | 'readonly';
	/** Authorized CLI owner for native permission, question, and elicitation requests. */
	onHarnessInteraction?: (
		request: HarnessInteractionRequest
	) => Promise<HarnessInteractionResolution> | HarnessInteractionResolution;
	/** Stable ownership identity included in native interaction requests. */
	nativeSessionId?: string;
	nativeTabId?: string;
	/**
	 * Images that go with the prompt, as data URLs. A turn that cannot deliver all of them (an SSH
	 * agent, a provider that takes none, native control) is refused before anything starts.
	 */
	images?: string[];
	/** Per-session model override (wins over agent-level model). */
	customModel?: string;
	/** Per-session effort/reasoning override (wins over agent-level). */
	customEffort?: string;
	/** The agent's Codex Cyber access program (Daybreak); unset is Off. */
	cyberAccessProgram?: string;
	/** Per-session extra CLI args (shell-quote aware, appended after built-in args). */
	customArgs?: string;
	/** Per-session env vars merged over agent-level customEnvVars and agent defaults. */
	customEnvVars?: Record<string, string>;
	/** Live desktop values; omitted by standalone CLI callers. */
	globalEnvVars?: Record<string, string>;
	agentConfigValues?: Record<string, unknown>;
	agentCommand?: string;
	/**
	 * The agent's Local Models gateway URL. The launch plan sets the provider's
	 * base-URL variable from it unless `customEnvVars` already sets that variable,
	 * and fails the spawn when the gateway cannot be used.
	 */
	gatewayUrl?: string;
	/**
	 * The agent's stored model source, as data (the launch validates it). One
	 * that names a source replaces `customModel` and the gateway: the launch plan
	 * points the harness at the source, and fails the spawn by name when the
	 * source cannot serve the model. It never falls back to the provider's model.
	 */
	runOn?: unknown;
	/**
	 * The agent's OWN custom binary (`SessionInfo.customPath`). Wins over the
	 * provider-level path, the same order a desktop tab spawn and a Cue run use
	 * (`resolveAgentBinary`). Local runs only: an invalid path warns and falls
	 * back. Ignored when `agentCommand` is set.
	 */
	sessionCustomPath?: string;
	/**
	 * Secret names the agent declared (`SessionInfo.requiredSecrets`, from bundle
	 * import). Resolved from systemd credentials, `/run/secrets` or the
	 * environment and put in this agent's environment only.
	 */
	requiredSecrets?: string[];
	/** The agent record's `projectKnowledge`: live project files its provider must be told about. */
	projectKnowledge?: ProjectKnowledge;
	/**
	 * Per-session Additional Directories. Providers that declare
	 * `supportsAdditionalDirectories` translate these into native grant flags via
	 * the definition's `additionalDirArgs` (e.g. `--add-dir`); every agent also
	 * receives them in the `{{ADDITIONAL_DIRECTORIES}}` system-prompt block built
	 * by `prepareMaestroSystemPromptCli()`. Mirrors the desktop `process:spawn`
	 * handler's `sessionAdditionalDirectories`. Grok refuses active requests in
	 * shared launch planning; a prompt block does not qualify a native grant.
	 */
	additionalDirectories?: AdditionalDirectory[];
	/**
	 * Per-session SSH remote config. When `enabled`, the spawn is wrapped with
	 * ssh so the agent runs on the remote host. Required for parity with the
	 * desktop app when sessions are configured for SSH remote execution.
	 */
	sshRemoteConfig?: AgentSshRemoteConfig;
	/**
	 * Maestro system prompt to deliver alongside the user message. Mirrors the
	 * desktop `process:spawn` handler's `appendSystemPrompt` field. For agents
	 * with `supportsAppendSystemPrompt: true` (Claude Code today) this is
	 * passed via `--append-system-prompt`; otherwise it's embedded into the
	 * first user turn (skipped on resume so it's not repeated). Callers should
	 * build this via `prepareMaestroSystemPromptCli()` in `./system-prompt.ts`.
	 */
	appendSystemPrompt?: string;
	/**
	 * The agent this turn belongs to. A refused turn can go to a Refusal model in
	 * another provider only when its settings for that provider are known.
	 */
	agent?: SessionInfo;
	/**
	 * Ask a Refusal model for a step the reply declines in words, when the user picked
	 * that (`refusalDeclinedStep: 'ask'`). Set by `send`. Auto Run and synopsis turns
	 * leave it off: what follows them reads the reply.
	 */
	askDeclinedStep?: boolean;
	/** Keep the provider's own fallback model from answering a refusal. Set by `spawnAgent`. */
	disableRefusalFallback?: boolean;
	/** Called when the model refused in this attempt, recovered or not. Set by `spawnAgent`. */
	onTurnRefusal?: (turn: TurnRefusal) => void;
	/**
	 * Claude token source (Claude Code only), forwarded so CLI Auto Run / batch /
	 * `send` honor the SAME per-agent selection the desktop chat does: API
	 * (`claude --print`), TUI (maestro-p), or Dynamic. Absent collapses to API
	 * via getClaudeTokenMode. See {@link ClaudeTokenSourceFields}.
	 */
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	maestroPPath?: string;
	/**
	 * maestro-p idle cap (`--max-wait`) when the turn runs through the TUI.
	 * Unset keeps maestro-p's 300s default; Auto Run passes its own inactivity
	 * budget (see autoRunMaestroPMaxWaitSeconds) so a silent test run survives.
	 */
	maestroPMaxWaitSeconds?: number;
	/**
	 * Who asked for this turn. Stamped into the agent's env as
	 * MAESTRO_QUERY_SOURCE so tooling downstream of the spawn can tell a
	 * playbook or Auto Run task apart from a `maestro send` the user typed -
	 * the processes are otherwise identical. Defaults to 'user'.
	 */
	querySource?: QuerySource;
	/**
	 * The spawned agent's place in a consult chain (see shared/consultBudget.ts),
	 * stated in its environment as MAESTRO_CONSULT_CHAIN / MAESTRO_CONSULT_DEPTH
	 * so the consults and delegations it makes spend that chain's one budget.
	 * Set by a spawn that IS a consult or delegation (`maestro-cli send`), with
	 * the place `admitConsult()` returned. Left unset everywhere else: the agent
	 * then keeps whatever chain this process is in.
	 */
	consultChain?: ConsultChain;
	/**
	 * Abort the turn. The shared stop ladder terminates the process tree and
	 * the result comes back with `outcome: 'interrupted'` - a user
	 * stop, never reported as a crash. An already-aborted signal returns
	 * immediately without spawning anything.
	 */
	signal?: AbortSignal;
}

/**
 * One attempt at a turn.
 *
 * When the provider refuses the effort level the turn asked for, the turn is
 * run once more with the effort left to the agent's own configuration. The
 * effort a CLI run sends usually came off Maestro's static ladder (a document
 * hint, the synopsis pin), and a provider can retire a rung without notice;
 * failing every task of a playbook on a value nobody typed is the wrong
 * outcome. The refusal is noted, so later `resolveTurnSettings` calls in this
 * run stop asking for the value and report why (see shared/effortRejection.ts).
 * Grok preserves the failure: these options carry neither automatic-hint
 * provenance nor a distinct fallback validated for the selected model/account/host.
 */
async function spawnWithEffortRetry(
	toolType: ToolType,
	cwd: string,
	prompt: string,
	agentSessionId: string | undefined,
	options: SpawnAgentOptions | undefined,
	deadlineAt: number | undefined
): Promise<AgentResult> {
	// A standalone Codex caller gets the same host-owned inactivity/tool
	// budgets as agents.send. Startup alone cannot catch a later auth/MCP stall.
	// Preserve an absolute ceiling only when the caller explicitly supplies one.
	if (toolType === 'codex')
		options = {
			...options,
			idle: options?.idle ?? HEADLESS_IDLE_PROFILE,
		};
	assertHeadlessIdleProfile(options?.idle, options?.timeoutMs);
	const runAttempt = async (attemptOptions?: SpawnAgentOptions): Promise<AgentResult> => {
		const signal = attemptOptions?.signal;
		if (signal?.aborted) return interruptedResult();
		const remainingMs = deadlineAt === undefined ? undefined : deadlineAt - Date.now();
		if (remainingMs !== undefined && remainingMs <= 0)
			return spawnFailureResult('Agent run stopped: absolute runtime ceiling exceeded');
		if (remainingMs === undefined && !signal)
			return spawnAgentOnce(toolType, cwd, prompt, agentSessionId, attemptOptions, deadlineAt);

		// Bound preparation only. Once a child exists its supervisor owns stop and
		// settlement, so the caller keeps authority until process cleanup finishes.
		let stopPreparation: () => void = () => {};
		const stopped = new Promise<AgentResult>((resolve) => {
			stopPreparation = () =>
				resolve(
					signal?.aborted
						? { ...interruptedResult(), error: 'Agent run cancelled' }
						: spawnFailureResult('Agent run stopped: absolute runtime ceiling exceeded')
				);
		});
		const timer = remainingMs === undefined ? undefined : setTimeout(stopPreparation, remainingMs);
		timer?.unref?.();
		const cleanupPreparation = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', stopPreparation);
		};
		signal?.addEventListener('abort', stopPreparation, { once: true });
		try {
			return await Promise.race([
				spawnAgentOnce(
					toolType,
					cwd,
					prompt,
					agentSessionId,
					{
						...attemptOptions,
						onProcessStarted: (pid) => {
							cleanupPreparation();
							attemptOptions?.onProcessStarted?.(pid);
						},
					},
					deadlineAt
				),
				stopped,
			]);
		} finally {
			cleanupPreparation();
		}
	};
	const result = await runAttempt(options);
	if (result.success || (!options?.customEffort && toolType !== 'grok')) return result;

	const rejection = parseEffortRejection(`${result.error ?? ''}\n${result.response ?? ''}`);
	if (!rejection) return result;

	noteEffortRejection(toolType, rejection);
	// Dropping Grok's override could resend the same configured value or change
	// an explicit choice. Diagnostic supported values are not fallback authority.
	if (toolType === 'grok') {
		console.error(`[maestro] ${describeEffortRejection(toolType, rejection)}`);
		return result;
	}
	console.error(
		`[maestro] ${describeEffortRejection(toolType, rejection)} Retrying at the agent's configured effort.`
	);
	return runAttempt({ ...options, customEffort: undefined });
}

/** The options `agent` spawns with on another provider: that provider's own settings. */
function optionsOnProvider(agent: SessionInfo, provider: ToolType): SpawnAgentOptions {
	const projected = projectTabProvider(agent, undefined, provider).agent;
	return {
		agentCommand: undefined,
		agentConfigValues: undefined,
		customArgs: projected.customArgs,
		sessionCustomPath: projected.customPath,
		customEnvVars: projected.customEnvVars,
		gatewayUrl: projected.gatewayUrl,
		cyberAccessProgram: projected.cyberAccessProgram,
		projectKnowledge: projected.projectKnowledge,
		enableMaestroP: projected.enableMaestroP,
		maestroPMode: projected.maestroPMode,
		maestroPPath: projected.maestroPPath,
		harnessControlMode: projected.harnessControlMode,
	};
}

/**
 * Spawn an agent with a prompt and return the result.
 *
 * A turn whose model refuses it is asked again on the Refusal model when the user
 * turned that on (`refusal/unattended.ts`), inside the same call and the same
 * `timeoutMs`. The caller gets the result of the last attempt. A step the reply
 * declines in words can be asked there too (`refusal/declined-step.ts`), and then the
 * caller gets both replies as one.
 */
export async function spawnAgent(
	toolType: ToolType,
	cwd: string,
	prompt: string,
	agentSessionId?: string,
	options?: SpawnAgentOptions
): Promise<AgentResult> {
	// Every attempt and its launch planning share one absolute ceiling.
	const deadlineAt = options?.timeoutMs ? Date.now() + options.timeoutMs : undefined;
	const turn: Omit<UnattendedTurn, 'prompt'> = {
		read: readSettingValue,
		turn: { provider: toolType, model: options?.customModel, runOn: options?.runOn },
		resumeSessionId: agentSessionId,
		where: { surface: 'cli', cwd },
		reportedWindow: reportedCliModelWindow,
		permissionMode: () => (options?.readOnlyMode ? 'readonly' : options?.permissionMode),
		cannotRun: (target) =>
			target.provider === toolType || options?.agent
				? null
				: `This turn can run on ${getAgentDisplayName(toolType)} only.`,
		notify: (message) => console.error(`[maestro] ${message}`),
	};
	const judge: UnattendedTurn['judge'] = (judged) =>
		checkReplyInApp({ agentId: options?.agent?.id ?? toolType, turn: judged });
	const sideStep = createUnattendedSideStep({ ...turn, prompt, judge });
	/** The turn's options on a Refusal model. */
	const optionsOnTarget = (target: RefusalTurnTarget): SpawnAgentOptions => ({
		...options,
		...(target.provider !== toolType && options?.agent
			? optionsOnProvider(options.agent, target.provider)
			: {}),
		...refusalLaunchSettings(target, { provider: toolType, effort: options?.customEffort }),
		// The native transport cannot run on a model source.
		...(target.runOn.type === 'source' ? { harnessControlMode: undefined } : {}),
	});
	const stopped = (ended: AgentResult): boolean =>
		ended.outcome === 'interrupted' ||
		options?.signal?.aborted === true ||
		(deadlineAt !== undefined && Date.now() >= deadlineAt);
	let onRefusalModel = false;

	const { result } = await runSideSteppedTurn(
		sideStep,
		async (step) => {
			if (!step) {
				return {
					result: await spawnWithEffortRetry(
						toolType,
						cwd,
						prompt,
						agentSessionId,
						options,
						deadlineAt
					),
				};
			}
			const provider = step.target?.provider ?? toolType;
			const foreign = provider !== toolType;
			onRefusalModel = step.target !== undefined;
			let refusal: TurnRefusal | undefined;
			const spawned = await spawnWithEffortRetry(
				provider,
				cwd,
				step.prompt,
				step.resumeSessionId,
				{
					...(step.target ? optionsOnTarget(step.target) : options),
					disableRefusalFallback: step.disableProviderFallback,
					onTurnRefusal: (turn) => {
						refusal = turn;
					},
				},
				deadlineAt
			);
			// A session of another provider is none of this agent's to resume.
			return {
				result: foreign ? { ...spawned, agentSessionId: undefined } : spawned,
				refusal,
			};
		},
		({ result: ended, refusal }: { result: AgentResult; refusal?: TurnRefusal }) => ({
			refusal,
			succeeded: ended.success,
			stopped: stopped(ended),
			sessionId: ended.agentSessionId,
			reply: ended.response,
			usedTools: ended.usedTools,
		})
	);

	// A Refusal model's own reply was judged above, while another model could take the turn.
	if (!options?.askDeclinedStep || onRefusalModel) return result;
	if (!result.success || !result.response || stopped(result)) return result;
	const reply = result.response;
	const followUp = await planDeclinedStep({ ...turn, request: prompt, reply, judge });
	// The check can take a while, so the user may have stopped the turn during it.
	if (!followUp || stopped(result)) return result;
	const asked = await spawnWithEffortRetry(
		followUp.target.provider,
		cwd,
		followUp.prompt,
		undefined,
		optionsOnTarget(followUp.target),
		deadlineAt
	);
	// The conversation goes on in the agent's own session, whose work succeeded.
	return {
		...result,
		response: joinDeclinedStepReply(reply, followUp, {
			succeeded: asked.success,
			reply: asked.response,
			error: asked.error,
		}),
	};
}

async function spawnAgentOnce(
	toolType: ToolType,
	cwd: string,
	prompt: string,
	agentSessionId?: string,
	options?: SpawnAgentOptions,
	deadlineAt?: number
): Promise<AgentResult> {
	if (options?.signal?.aborted) return interruptedResult();

	// The agent's own binary, resolved once for every local transport below. Over
	// SSH the remote resolves its own binary, so the local path is not used there.
	const sessionAgentCommand =
		!options?.agentCommand && options?.sessionCustomPath && !options.sshRemoteConfig?.enabled
			? await resolveSessionAgentCommand(toolType, options.sessionCustomPath)
			: undefined;
	const agentCommand = options?.agentCommand ?? sessionAgentCommand;

	if (
		options &&
		resolveHarnessControlMode({ toolType, harnessControlMode: options.harnessControlMode }) ===
			'native'
	) {
		if (options.sshRemoteConfig?.enabled) {
			return spawnFailureResult('Native CLI control is local-only; use the current SSH transport');
		}
		if (options.images?.length) {
			return spawnFailureResult('Native CLI control takes no images. Nothing was started.');
		}
		const command = agentCommand ?? (await resolveLocalAgentCommand(toolType));
		const { spawnNativeSdkAgent } = await import('./native-sdk-agent');
		return spawnNativeSdkAgent(toolType, cwd, prompt, agentSessionId, options, command);
	}
	const readOnly = options?.readOnlyMode;
	const sshRemoteConfig = options?.sshRemoteConfig;
	const overrides: SpawnOverrides = {
		requireProcessExit: options?.requireProcessExit,
		signal: options?.signal,
		pluginRunProofFile: options?.pluginRunProofFile,
		mcpCliScriptPath: options?.mcpCliScriptPath,
		timeoutMs: options?.timeoutMs,
		deadlineAt,
		idle: options?.idle,
		onProgress: options?.onProgress,
		onProcessStarted: options?.onProcessStarted,
		customModel: options?.customModel,
		customEffort: options?.customEffort,
		cyberAccessProgram: options?.cyberAccessProgram,
		customArgs: options?.customArgs,
		customEnvVars: options?.customEnvVars,
		gatewayUrl: options?.gatewayUrl,
		runOn: options?.runOn,
		requiredSecrets: options?.requiredSecrets,
		projectKnowledge: options?.projectKnowledge,
		globalEnvVars: options?.globalEnvVars,
		agentConfigValues: options?.agentConfigValues,
		agentCommand,
		sessionCustomPath: sessionAgentCommand,
		appendSystemPrompt: options?.appendSystemPrompt,
		additionalDirectories: options?.additionalDirectories,
		querySource: options?.querySource,
		consultChain: options?.consultChain,
		permissionMode: options?.permissionMode,
		maestroPMaxWaitSeconds: options?.maestroPMaxWaitSeconds,
		images: options?.images,
		disableRefusalFallback: options?.disableRefusalFallback,
		onTurnRefusal: options?.onTurnRefusal,
	};
	// Single source of truth for the token-source triple (never a partial forward).
	const tokenSource = getClaudeTokenSourceFields(options);

	try {
		if (toolType === 'claude-code') {
			return await spawnClaudeAgent(
				cwd,
				prompt,
				agentSessionId,
				readOnly,
				sshRemoteConfig,
				overrides,
				tokenSource
			);
		}

		if (hasCapability(toolType, 'usesJsonLineOutput')) {
			return await spawnJsonLineAgent(
				toolType,
				cwd,
				prompt,
				agentSessionId,
				readOnly,
				sshRemoteConfig,
				overrides
			);
		}
	} finally {
		if (overrides.imageTempFiles) removeTempFiles(overrides.imageTempFiles);
	}

	return spawnFailureResult(`Unsupported agent type for batch mode: ${toolType}`);
}

/**
 * Read a markdown document and count unchecked tasks.
 * `missingPath` is set when the file does not exist, so a caller can name the
 * document instead of reporting it as one with no tasks.
 */
export function readDocAndCountTasks(
	folderPath: string,
	filename: string
): { content: string; taskCount: number; missingPath?: string } {
	const filePath = `${folderPath}/${filename}.md`;

	try {
		const content = fs.readFileSync(filePath, 'utf-8');
		return { content, taskCount: countMarkdownTasks(content).unchecked };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return { content: '', taskCount: 0, missingPath: filePath };
		}
		return { content: '', taskCount: 0 };
	}
}

/**
 * Read a markdown document and extract unchecked task text
 */
export function readDocAndGetTasks(
	folderPath: string,
	filename: string
): { content: string; tasks: string[] } {
	const filePath = `${folderPath}/${filename}.md`;

	try {
		const content = fs.readFileSync(filePath, 'utf-8');
		return { content, tasks: listUncheckedTaskTexts(content) };
	} catch {
		return { content: '', tasks: [] };
	}
}

export { uncheckAllTasks } from '../../shared/markdownTaskScan';

/**
 * Write content to a document
 */
export function writeDoc(folderPath: string, filename: string, content: string): void {
	const filePath = `${folderPath}/${filename}`;
	fs.writeFileSync(filePath, content, 'utf-8');
}
