/**
 * Agent Definitions
 *
 * Contains the configuration definitions for all supported AI agents.
 * This includes CLI arguments, configuration options, and default settings.
 */

import type {
	AdditionalDirectory,
	AgentCapabilities,
	AgentConfig as BaseAgentConfig,
} from '../../types';
import { isWindows } from '../../platformDetection';
import { codexCyberAccessArgs } from '../../codexCyberAccess';
import {
	OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
	OPENCODE_READ_ONLY_CONFIG_CONTENT,
} from '../../opencodePermissions';
import { openCodeModelEffortArgs, type OpenCodeEffortForm } from '../../opencodeModelVariant';
import { dirsWithAnyAccess, dirsWithWriteAccess, repeatDirFlag } from '../../additionalDirectories';
export type { AgentCapabilities } from '../../types';

/**
 * Grok's vendor-compatibility cells, all switched off for a Maestro-owned
 * launch. Out of the box grok 1.0.70 scans Claude's and Cursor's
 * skills, rules, named instruction files (CLAUDE.md), MCP servers and hooks
 * even under an isolated GROK_HOME, because those live in ~/.claude and
 * ~/.cursor, not in the grok home. The names are grok's own documented
 * overrides (docs/user-guide/26-config-reference.md, `compat.<vendor>.<surface>`,
 * env > config.toml > default), verified offline: with them `grok inspect
 * --json` reports every cell `enabled: false, source: "env"` and lists the
 * Claude skills and hooks as `compatibilityStatus: "disabled"`. The
 * `sessions` cells stay on: grok documents them as staged and inert.
 *
 * What these do NOT reach: Claude's permission files
 * (~/.claude/settings.json and settings.local.json, plus the project's).
 * 1.0.70 has no compat cell, environment variable or config key for them;
 * `grok inspect --json` still lists them under `permissions.sources` with
 * every cell off. src/main/agents/grok-inspect-probe.ts names that blocker.
 */
export const GROK_COMPAT_ISOLATION_ENV_VARS: Readonly<Record<string, string>> = Object.freeze({
	GROK_CLAUDE_AGENTS_ENABLED: 'false',
	GROK_CLAUDE_HOOKS_ENABLED: 'false',
	GROK_CLAUDE_MCPS_ENABLED: 'false',
	GROK_CLAUDE_RULES_ENABLED: 'false',
	GROK_CLAUDE_SKILLS_ENABLED: 'false',
	GROK_CURSOR_AGENTS_ENABLED: 'false',
	GROK_CURSOR_HOOKS_ENABLED: 'false',
	GROK_CURSOR_MCPS_ENABLED: 'false',
	GROK_CURSOR_RULES_ENABLED: 'false',
	GROK_CURSOR_SKILLS_ENABLED: 'false',
});

// ============ Configuration Types ============

/**
 * Base configuration option fields shared by all types
 */
interface BaseConfigOption {
	key: string; // Storage key
	label: string; // UI label
	description: string; // Help text
}

/**
 * Checkbox configuration option (boolean value)
 */
interface CheckboxConfigOption extends BaseConfigOption {
	type: 'checkbox';
	default: boolean;
	argBuilder?: (value: boolean) => string[];
}

/**
 * Text configuration option (string value)
 */
interface TextConfigOption extends BaseConfigOption {
	type: 'text';
	default: string;
	argBuilder?: (value: string) => string[];
}

/**
 * Number configuration option (numeric value)
 */
interface NumberConfigOption extends BaseConfigOption {
	type: 'number';
	default: number;
	argBuilder?: (value: number) => string[];
}

/**
 * Select configuration option (string value from predefined options)
 *
 * Options can be:
 * - Static: `options` array provided directly (e.g., Factory Droid reasoning effort)
 * - Dynamic: `dynamic: true` with optional `options` as fallback.
 *   Dynamic options are fetched at runtime via `agents:getConfigOptions` IPC.
 */
interface SelectConfigOption extends BaseConfigOption {
	type: 'select';
	default: string;
	options?: string[]; // Static options (or fallback for dynamic). Optional when dynamic is true.
	dynamic?: boolean; // If true, options are fetched at runtime via discoverConfigOptions()
	/** Display text per option value; a value without an entry shows as itself. */
	optionLabels?: Record<string, string>;
	argBuilder?: (value: string) => string[];
}

/**
 * Configuration option types for agent-specific settings.
 * Uses discriminated union for full type safety.
 */
export type AgentConfigOption =
	| CheckboxConfigOption
	| TextConfigOption
	| NumberConfigOption
	| SelectConfigOption;

/**
 * Full agent configuration including runtime detection state.
 * Extends the serializable BaseAgentConfig (from shared/types) with
 * function-typed fields for CLI argument building (main process only).
 */
export interface AgentConfig extends BaseAgentConfig {
	// Narrow optionals to required for the main process full config
	binaryName: string;
	command: string;
	args: string[];
	capabilities: AgentCapabilities;
	// Override configOptions with the richer local type that includes argBuilder
	configOptions?: AgentConfigOption[];

	// Argument builders for dynamic CLI construction (function-typed, not serializable)
	// These are optional - agents that don't have them use hardcoded behavior
	batchModePrefix?: string[]; // Args added before base args for batch mode (e.g., ['run'] for OpenCode)
	batchModeArgs?: string[]; // Args only applied in batch mode (e.g., ['--skip-git-repo-check'] for Codex exec)
	/** Batch args that would bypass native approval prompts are omitted in Standard mode. */
	skipBatchModeArgsInStandardMode?: boolean;
	jsonOutputArgs?: string[]; // Args for JSON output format (e.g., ['--format', 'json'])
	resumeArgs?: (sessionId: string) => string[]; // Function to build resume args
	/**
	 * Args that turn a resumed turn into a throwaway branch of the session: the
	 * turn reads the whole conversation but writes nothing back to it and leaves
	 * no new transcript on disk. Only applied together with `resumeArgs`. Used by
	 * side questions (`/btw`), which must never land in the tab's own history.
	 * Agents without it cannot answer a side question with context.
	 */
	ephemeralForkArgs?: string[];
	/**
	 * Args that stop a fresh (non-resumed) turn from saving a session at all.
	 * The no-session counterpart of `ephemeralForkArgs`: a side question on a tab
	 * that has not had a turn yet must not leave a transcript behind either.
	 */
	noPersistenceArgs?: string[];
	readOnlyArgs?: string[]; // Args for read-only/plan mode (e.g., ['--agent', 'plan'])
	noToolsArgs?: string[]; // Args that disable ALL tool use, forcing a pure text response (e.g., ['--tools', ''] for Claude). Used by tab naming so a task-like first message produces a name instead of triggering a real agentic investigation.
	modelArgs?: (modelId: string) => string[]; // Function to build model selection args (e.g., ['--model', modelId])
	/**
	 * Build the model args that also carry an effort level, for a CLI whose
	 * levels belong to the model (OpenCode's variants). `form` is the one the
	 * installed version reads. `applyAgentConfigOverrides()` applies it, and only
	 * for a level the chosen model lists.
	 */
	modelEffortArgs?: (modelId: string, effort: string, form: OpenCodeEffortForm) => string[];
	/**
	 * Build the args that request a Cyber access program (Codex Daybreak) for a
	 * turn. Set only on providers whose CLI takes one; the session's typed
	 * `cyberAccessProgram` field is applied through it by
	 * `applyAgentConfigOverrides()`, so every spawn path (desktop, CLI, Cue,
	 * group chat, consults) emits the same flag.
	 */
	cyberAccessProgramArgs?: (program: string) => string[];
	workingDirArgs?: (dir: string) => string[]; // Function to build working directory args (e.g., ['-C', dir])
	/**
	 * Build the CLI args that grant the agent access to directories outside its
	 * working directory (Maestro's "Additional Directories").
	 *
	 * The provider owns the whole mapping, not just one path, because the CLIs do
	 * NOT agree on what a grant means:
	 *   - Claude Code / Copilot-CLI: `--add-dir` allows tool ACCESS to the dir (read + write).
	 *   - Codex: `--add-dir` adds a WRITABLE root to the sandbox; reads are governed separately.
	 * Handing each provider the full `AdditionalDirectory[]` lets it decide which
	 * grants its flag can actually express and drop the rest.
	 *
	 * Set this iff `capabilities.supportsAdditionalDirectories` is true - the
	 * agent-completeness test enforces both directions. Agents that leave it
	 * undefined fall back to prompt-only enforcement via
	 * `{{ADDITIONAL_DIRECTORIES}}`, which every agent gets regardless.
	 */
	additionalDirArgs?: (dirs: AdditionalDirectory[]) => string[];
	imageArgs?: (imagePath: string) => string[]; // Function to build image attachment args (e.g., ['-i', imagePath] for Codex)
	imagePromptBuilder?: (imagePaths: string[]) => string; // Function to embed image references into the prompt (e.g., Copilot @mentions)
	promptArgs?: (prompt: string) => string[]; // Function to build prompt args (e.g., ['-p', prompt] for OpenCode)
	// Args that deliver a prompt stored in a file (for example, omp's @path message).
	// Replaces the final prompt and its separator where required, keeping embedded
	// system prompts below Windows command-line limits.
	promptFileArgs?: (promptFilePath: string) => string[];
	/**
	 * Opt into an owned prompt file on every host/surface, ahead of stdin or
	 * SSH script delivery. Requires promptFileArgs and a host-owned destination.
	 * This describes native input, not a public capability or materialization.
	 */
	promptFile?: {
		/** ACP JSON preserves text verbatim and can carry admitted embedded images. */
		format: 'text' | 'acp-json';
		/** All native prompt-source aliases, which must be absent from base args. */
		exclusivePromptFlags: readonly string[];
	};
	stdinPromptArgs?: string[]; // Args required to read a raw query from stdin instead of argv
	/**
	 * Wraps a stdin-delivered prompt in the envelope the CLI reads (for example,
	 * one NDJSON message line). Absent: the prompt is written as raw text. Applied
	 * by `encodeStdinPrompt()` at every raw-stdin write, so a CLI whose only stdin
	 * input is a message format can still take long prompts off the command line.
	 */
	stdinPromptEncoder?: (prompt: string) => string;
	/**
	 * Send every local prompt over stdin, on every host, so it never shows in the
	 * process list and `pkill -f <word>` cannot match it. Set it only for a CLI
	 * whose stdin prompt is verified; needs `supportsPromptViaStdin`.
	 */
	keepPromptOffArgv?: boolean;
	noPromptSeparator?: boolean; // If true, don't add '--' before the prompt in batch mode (OpenCode doesn't support it)
	defaultEnvVars?: Record<string, string>; // Default environment variables for this agent (merged with user customEnvVars)
	/**
	 * Args passed only while an env var is on for the turn, for a feature the
	 * variable alone no longer switches off. `applyAgentConfigOverrides()` emits
	 * them, so every spawn path gets the same flag, and a user who sets the
	 * variable to `0` gets neither the variable's effect nor the args.
	 */
	envGatedArgs?: { envVar: string; args: string[] };
	readOnlyEnvOverrides?: Record<string, string>; // Env var overrides applied in read-only mode (replaces keys from defaultEnvVars)
	batchModeEnvVars?: Record<string, string>; // Env vars applied ONLY to CLI batch spawns (maestro-cli send). Not applied to desktop UI or --live path. Use for settings that only make sense in short-lived non-interactive sessions (e.g., disabling background tasks).

	/**
	 * Binary used when this agent is spawned in API/headless mode (e.g. `claude --print`).
	 * When set together with `interactiveCommand`, the spawner picks between the two based on
	 * the per-tab Claude interactive mode resolution. When unset, `command` is the only binary
	 * (i.e. the agent has no interactive variant). Phase 2 only populates this for `claude-code`.
	 */
	apiCommand?: string;

	/**
	 * Args used in API/headless mode. Composed with custom args, model args, resume args, etc.
	 * by `buildAgentArgs()` exactly like `args`. Set alongside `apiCommand`.
	 */
	apiModeArgs?: string[];

	/**
	 * Binary used when this agent is spawned in interactive mode. For `claude-code`, this is
	 * `maestro-p` - a wrapper that drives Claude's TUI to preserve the user's Max plan quota.
	 * SSH-enabled tabs always skip this and use `apiCommand` instead, since interactive mode
	 * requires the real claude TUI binary to be present locally.
	 */
	interactiveCommand?: string;

	/**
	 * Args used in interactive mode. Composed with custom args, model args, resume args, etc.
	 * just like `args`/`apiModeArgs`. For `claude-code`, these are forwarded by `maestro-p`
	 * into the underlying claude TUI invocation.
	 */
	interactiveModeArgs?: string[];
}

/**
 * Agent definition without runtime detection state (used for static definitions)
 */
export type AgentDefinition = Omit<AgentConfig, 'available' | 'path' | 'capabilities'>;

/**
 * Image prefix for agents that have no attachment flag but CAN open an image
 * file with their own file-reading tool (Grok `read_file`, Antigravity
 * `view_file`). The temp file's absolute path is all they need: verified live
 * on grok 1.0.41 and agy 1.2.16, fresh and resumed, with the image outside the
 * workspace, which is where `saveImageToTempFile` and the SSH builder put it.
 * Plain paths, not Copilot's `@mentions`: both CLIs read `@` as literal text.
 */
function plainPathImagePrompt(imagePaths: string[]): string {
	return imagePaths.length > 0
		? `Use these attached images as context:\n${imagePaths.join('\n')}\n\n`
		: '';
}

/** Build a CLI flag pair `[flag, trimmed]` when a config option value is non-blank. */
function trimmedFlagArgBuilder(flag: string): (value: string) => string[] {
	return (value: string) => {
		const trimmed = value?.trim();
		return trimmed ? [flag, trimmed] : [];
	};
}

/** Standard text Model override config option backed by a CLI flag. */
function textModelOption(flag: string, description: string): TextConfigOption {
	return {
		key: 'model',
		type: 'text',
		label: 'Model',
		description,
		default: '',
		argBuilder: trimmedFlagArgBuilder(flag),
	};
}

/** Standard Context Window Size number config option. */
function contextWindowOption(defaultSize: number, description: string): NumberConfigOption {
	return {
		key: 'contextWindow',
		type: 'number',
		label: 'Context Window Size',
		description,
		default: defaultSize,
	};
}

/** Values Codex accepts for `model_reasoning_summary`. */
const CODEX_REASONING_SUMMARIES = ['auto', 'concise', 'detailed', 'none'];

/**
 * Reasoning Summary choice that sends no flag. Exec turns then use Codex's own
 * config; app-server turns still request auto (the turn/start fallback).
 */
const CODEX_REASONING_SUMMARY_INHERIT = 'inherit';

/**
 * Session-only agy settings (`--settings`) that deny every mutating action:
 * shell commands, file writes, URL execution and MCP tools. Rule grammar is
 * `action(target)` from agy's settings schema; deny beats ask and allow in
 * every permission mode.
 */
export const ANTIGRAVITY_READ_ONLY_SETTINGS = JSON.stringify({
	permissions: { deny: ['command(*)', 'write_file(*)', 'execute_url(*)', 'mcp(*)'] },
});

/** {@link ANTIGRAVITY_READ_ONLY_SETTINGS} plus file and URL reads: no tool can run. */
export const ANTIGRAVITY_NO_TOOLS_SETTINGS = JSON.stringify({
	permissions: {
		deny: [
			'command(*)',
			'read_file(*)',
			'write_file(*)',
			'read_url(*)',
			'execute_url(*)',
			'mcp(*)',
		],
	},
});

// ============ Agent Definitions ============

const OPENCODE_DEFINITION: AgentDefinition = {
	id: 'opencode',
	name: 'OpenCode',
	binaryName: 'opencode',
	command: 'opencode',
	args: [], // Base args (none for OpenCode - batch mode uses 'run' subcommand)
	// OpenCode CLI argument builders
	// Batch mode: opencode run --format json --thinking [--model provider/model] [--session <id>] [--agent plan] "prompt"
	// YOLO mode (auto-approve all permissions) is enabled via OPENCODE_CONFIG_CONTENT env var.
	// This prevents OpenCode from prompting for permission on external_directory access, which would hang in batch mode.
	batchModePrefix: ['run'], // OpenCode uses 'run' subcommand for batch mode
	// JSON output format. `--thinking` makes `run` emit `reasoning` events; without
	// it OpenCode drops reasoning parts and the Thinking toggle has nothing to show.
	// It rides here rather than batchModeArgs so read-only (plan) runs keep it too.
	jsonOutputArgs: ['--format', 'json', '--thinking'],
	resumeArgs: (sessionId: string) => ['--session', sessionId], // Resume with session ID
	readOnlyArgs: ['--agent', 'plan'], // Read-only/plan mode
	readOnlyCliEnforced: true, // CLI enforces read-only via --agent plan and its deny rules in OPENCODE_CONFIG_CONTENT
	modelArgs: (modelId: string) => ['--model', modelId], // Model selection (e.g., 'ollama/qwen3:8b')
	modelEffortArgs: openCodeModelEffortArgs, // 2.x: --model provider/model#high, 1.x: --model provider/model --variant high
	imageArgs: (imagePath: string) => ['-f', imagePath], // Image/file attachment: opencode run -f /path/to/image.png -- "prompt"
	// Use '--' separator before prompt to prevent yargs from misinterpreting
	// leading '---' (YAML frontmatter in slash command prompts) as flags (#527)
	// Default env vars: enable YOLO mode (allow all permissions including external_directory)
	// Disable the question tool via both methods:
	// - "question": "deny" in permission block (per OpenCode GitHub issue workaround)
	// - "question": false in tools block (original approach)
	// The question tool waits for stdin input which hangs batch mode
	// Users can override by setting customEnvVars in agent config
	// The user's own deny rules from opencode.json are re-appended at local spawn
	// time by withOpenCodeUserDenyRules(), so this blanket allow cannot override them (#2265).
	defaultEnvVars: {
		OPENCODE_CONFIG_CONTENT: OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
	},
	// In read-only mode, keep blanket permission grants to prevent stdin prompts that hang batch mode.
	// Read-only enforcement is --agent plan (readOnlyArgs) plus the rules this config sets on
	// the plan agent; the blanket allow would otherwise replace plan's own rules.
	// Keep question tool disabled to prevent stdin hangs in batch mode.
	readOnlyEnvOverrides: {
		OPENCODE_CONFIG_CONTENT: OPENCODE_READ_ONLY_CONFIG_CONTENT,
	},
	// Agent-specific configuration options shown in UI
	configOptions: [
		textModelOption(
			'--model',
			'Model to use (e.g., "ollama/qwen3:8b", "anthropic/claude-sonnet-4-20250514"). Leave empty for default.'
		),
		contextWindowOption(
			128000,
			'Maximum context window size in tokens. Required for context usage display. Varies by model (e.g., 400000 for Claude/GPT-5.2, 128000 for GPT-4o).'
		),
	],
};

/**
 * Static definitions for all supported agents.
 * These are the base configurations before runtime detection adds availability info.
 */
export const AGENT_DEFINITIONS: AgentDefinition[] = [
	{
		id: 'terminal',
		name: 'Terminal',
		// Use platform-appropriate default shell
		binaryName: isWindows() ? 'powershell.exe' : 'bash',
		command: isWindows() ? 'powershell.exe' : 'bash',
		args: [],
		requiresPty: true,
		hidden: true, // Internal agent, not shown in UI
	},
	{
		id: 'claude-code',
		name: 'Claude Code',
		binaryName: 'claude',
		// `command` + `args` remain the API-mode default so non-mode-aware spawn sites continue
		// to work unchanged. The `apiCommand`/`interactiveCommand` pair is consulted by the
		// desktop spawner (see `src/main/ipc/handlers/process.ts`) to pick a binary per turn
		// based on per-tab Claude interactive mode state.
		command: 'claude',
		args: ['--print', '--verbose', '--output-format', 'stream-json'],
		// Verified on 2.1.355: `claude --print` and maestro-p both read the prompt
		// (slash commands included) from stdin when argv has none.
		keepPromptOffArgv: true,
		apiCommand: 'claude',
		apiModeArgs: ['--print', '--verbose', '--output-format', 'stream-json'],
		interactiveCommand: 'maestro-p',
		// maestro-p forwards these to the underlying claude TUI invocation.
		interactiveModeArgs: [],
		// Full permission mode: bypass all Claude permission checks. In 'standard'
		// mode the permission relay mediates each tool call instead.
		fullAccessArgs: ['--dangerously-skip-permissions'],
		resumeArgs: (sessionId: string) => ['--resume', sessionId], // Resume with session ID; works for both api and interactive (forwarded by maestro-p)
		// `--fork-session` gives the resumed turn a new session id, so the original
		// transcript is never appended to; `--no-session-persistence` stops the fork
		// itself from being written, so nothing shows up in the session browser.
		// Print mode only: maestro-p tails the transcript it resumed, which a fork
		// never writes, so side questions always run `claude --print`.
		ephemeralForkArgs: ['--fork-session', '--no-session-persistence'],
		noPersistenceArgs: ['--no-session-persistence'],
		// Read-only/plan mode. Plan mode governs the file tools; the shell tools are denied by name, because a deny rule
		// outranks every other permission source and also covers subagents. With Bash off, claude offers Glob and Grep
		// instead, so searching still works. One flag per tool: PowerShell would split a comma list.
		readOnlyArgs: [
			'--permission-mode',
			'plan',
			'--disallowedTools=Bash',
			'--disallowedTools=PowerShell',
			'--disallowedTools=Monitor',
		],
		readOnlyCliEnforced: true, // CLI enforces read-only via the args above
		// `--add-dir` allows tool access to a dir (read AND write), so it maps to
		// every grant the user made. It cannot express "write but never read" -
		// the {{ADDITIONAL_DIRECTORIES}} prompt block carries that rule.
		additionalDirArgs: (dirs) => repeatDirFlag('--add-dir', dirsWithAnyAccess(dirs)),
		noToolsArgs: ['--tools', ''], // `--tools ""` disables every built-in tool (used by tab naming)
		modelArgs: (modelId: string) => ['--model', modelId], // Model selection: claude --model sonnet
		// Disable Claude Code's background-task feature across every spawn path (desktop UI, CLI batch, --live, SSH).
		// Two motivations: (a) batch sessions exit before background tasks finish, losing results (#861); and (b) the
		// `Bash run_in_background` + `Monitor` poll wrapper deadlocks on a self-matching `pgrep -f` when the watched
		// regex appears in the wrapper's own argv - observed multiple times in long-running desktop tabs, where the
		// claude process sits forever waiting on a zsh `until` loop that can never satisfy its exit predicate.
		// Users who need background tasks can override with `0` in their shell, Shell Configuration or per-agent
		// customEnvVars.
		defaultEnvVars: {
			CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
		},
		// The variable alone no longer covers `Monitor`: claude 2.1.358 still offers it with the variable set. On the
		// TUI path maestro-p quits claude when the turn ends, which kills the Monitor, so the agent has promised to
		// watch something that nothing is watching. Deny the tool by name while the variable is on. Keep the `=` form:
		// `--disallowedTools Monitor` is variadic and swallows a positional prompt that follows it.
		envGatedArgs: {
			envVar: 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
			args: ['--disallowedTools=Monitor'],
		},
		configOptions: [
			textModelOption(
				'--model',
				'Model override (e.g., "sonnet", "opus", "haiku", or full name like "claude-sonnet-4-6"). Leave empty to use the default.'
			),
			{
				key: 'effort',
				type: 'select',
				label: 'Effort',
				description: 'How much effort the model should put into its response.',
				dynamic: true,
				// Static safety net used when runtime discovery scrapes nothing from the
				// Claude CLI (e.g. Anthropic rewords --help / the validation warning again).
				// Without this the effort pill and dropdown vanish entirely. Discovery still
				// wins when it succeeds, so newly-added levels surface automatically.
				options: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
				default: '',
				argBuilder: trimmedFlagArgBuilder('--effort'),
			},
		],
	},
	{
		id: 'codex',
		name: 'Codex',
		binaryName: 'codex',
		command: 'codex',
		// Base args for interactive mode (no flags that are exec-only)
		args: [],
		// Codex CLI argument builders
		// Batch mode: codex [-C dir] exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check [resume <id>] -- "prompt"
		// Read-only mode: codex [-C dir] exec --json --sandbox read-only --skip-git-repo-check [resume <id>] -- "prompt"
		// `-C` is a root-level global flag and MUST appear before the `exec` subcommand
		// or Codex silently ignores it (see #959). buildAgentArgs prepends workingDirArgs accordingly.
		// Sandbox modes:
		//   - Default (YOLO): --dangerously-bypass-approvals-and-sandbox (full system access, required by Maestro)
		//   - Read-only: --sandbox read-only (can only read files)
		batchModePrefix: ['exec'], // Codex uses 'exec' subcommand for batch mode
		batchModeArgs: ['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'], // Args only valid on 'exec' subcommand
		skipBatchModeArgsInStandardMode: true,
		jsonOutputArgs: ['--json'], // JSON output format (must come before resume subcommand)
		resumeArgs: (sessionId: string) => ['resume', sessionId], // Resume with session/thread ID
		// Read-only/plan mode. Do NOT add --dangerously-bypass-approvals-and-sandbox
		// here: it does what its name says and NULLIFIES --sandbox read-only, so
		// read-only consults were writing files (verified live on codex 0.149.0:
		// with the bypass flag a `touch` succeeded; with --sandbox read-only alone
		// the OS sandbox denied it, the model got the error, and the run continued
		// non-interactively - `exec` has no approval prompt to bypass).
		readOnlyArgs: ['--sandbox', 'read-only', '--skip-git-repo-check'],
		readOnlyCliEnforced: true, // CLI enforces read-only via --sandbox read-only
		// Codex's `--add-dir` is narrower than Claude's: it adds a WRITABLE root to
		// the sandbox ("Additional directories that should be writable alongside the
		// primary workspace"). So only write grants map to it. Read-only grants are
		// left to the sandbox's read policy plus the prompt block.
		additionalDirArgs: (dirs) => repeatDirFlag('--add-dir', dirsWithWriteAccess(dirs)),
		yoloModeArgs: ['--dangerously-bypass-approvals-and-sandbox'], // Full access mode
		workingDirArgs: (dir: string) => ['-C', dir], // Set working directory
		imageArgs: (imagePath: string) => ['-i', imagePath], // Image attachment: codex exec -i /path/to/image.png
		modelArgs: (modelId: string) => ['-m', modelId], // Model selection: codex exec -m gpt-5.3-codex
		// Daybreak: `--cyber-access-program <program>` is accepted by `codex`,
		// `codex exec` and `codex exec resume`, so it is safe after the resume
		// selector where config options land. Off (unset) emits nothing. On the
		// app-server transport, the invocation parser carries it onto turn/start.
		cyberAccessProgramArgs: (program: string) => codexCyberAccessArgs(program),
		// Agent-specific configuration options shown in UI
		configOptions: [
			textModelOption(
				'-m',
				'Model override (e.g., gpt-5.3-codex, o3). Leave empty to use the default from ~/.codex/config.toml.'
			),
			{
				key: 'reasoningEffort',
				type: 'select',
				label: 'Reasoning Effort',
				description: 'How much the model should reason before responding.',
				dynamic: true,
				// Static fallback used when ~/.codex/models_cache.json hasn't been
				// written yet (e.g. fresh install) so the dropdown still renders.
				// No `minimal`: no model in the catalogue accepts it any more, and the
				// API answers it with a 400, so offering it here fails every turn.
				options: ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
				default: '',
				// The config key is `model_reasoning_effort`. Codex 0.162 answers the
				// old `reasoning.effort` with "`reasoning` is ignored" and runs at the
				// config.toml default, so the picker silently did nothing (#1744).
				argBuilder: (value: string) =>
					value && value.trim() ? ['-c', `model_reasoning_effort="${value.trim()}"`] : [],
			},
			{
				key: 'reasoningSummary',
				type: 'select',
				label: 'Reasoning Summary',
				description:
					'Readable reasoning summaries for the Thinking display. Auto requests them. If your provider rejects summaries (some custom or non-OpenAI providers do), choose None.',
				options: [...CODEX_REASONING_SUMMARIES, CODEX_REASONING_SUMMARY_INHERIT],
				optionLabels: {
					auto: 'Auto (recommended)',
					concise: 'Concise',
					detailed: 'Detailed',
					none: 'None',
					[CODEX_REASONING_SUMMARY_INHERIT]: 'Codex config (exec turns only)',
				},
				// Codex's own model default is "none", which leaves Thinking at one line.
				default: 'auto',
				// Stored values reach here unvalidated (CLI `settings agent set`, hand
				// edits), and anything outside the enum makes Codex refuse the config,
				// so only allowlisted values are ever interpolated. A stored '' is the
				// old default (the config save writes the whole merged object, so it is
				// on disk widely) and means auto; 'inherit' and anything unknown send
				// nothing.
				argBuilder: (value: string | undefined) => {
					const summary = value === '' || value === undefined ? 'auto' : value;
					return CODEX_REASONING_SUMMARIES.includes(summary)
						? ['-c', `model_reasoning_summary="${summary}"`]
						: [];
				},
			},
		],
	},
	{
		id: 'gemini-cli',
		name: 'Gemini CLI',
		hidden: true, // Not shipping; superseded by Antigravity. Kept for type/back-compat, hidden from UI.
		binaryName: 'gemini',
		command: 'gemini',
		args: [],
		batchModePrefix: [],
		batchModeArgs: ['-y'],
		jsonOutputArgs: ['--output-format', 'stream-json'],
		resumeArgs: (sessionId: string) => ['--resume', sessionId],
		// Note: --approval-mode plan requires experimental.plan to be enabled in Gemini CLI config.
		// Until that feature is generally available, read-only behavior is enforced via system
		// prompt instructions instead. The -y flag is still needed for non-interactive execution
		// (tab naming, context grooming) to prevent approval prompts from hanging batch mode.
		readOnlyArgs: ['-y'],
		readOnlyCliEnforced: false, // No CLI-level read-only enforcement; prompt-only
		yoloModeArgs: ['-y'],
		workingDirArgs: (dir: string) => ['--include-directories', dir],
		imageArgs: undefined,
		modelArgs: (modelId: string) => ['-m', modelId],
		promptArgs: (prompt: string) => ['-p', prompt],
		configOptions: [
			{
				key: 'model',
				type: 'select' as const,
				label: 'Model',
				description:
					'Model to use. Auto lets Gemini route between Pro and Flash based on task complexity.',
				options: [
					'',
					'auto',
					'pro',
					'flash',
					'flash-lite',
					'gemini-2.5-pro',
					'gemini-2.5-flash',
					'gemini-3-pro-preview',
					'gemini-3-flash-preview',
				],
				default: '',
				argBuilder: trimmedFlagArgBuilder('-m'),
			},
			contextWindowOption(
				1048576,
				'Maximum context window size in tokens. Common values: 1048576 (Gemini 2.5 Pro), 32767 (Gemini 2.5 Flash).'
			),
		],
	},
	{
		id: 'antigravity',
		name: 'Antigravity CLI',
		binaryName: 'agy',
		command: 'agy',
		args: [],
		batchModePrefix: [],
		// Headless mode soft-denies anything that would normally prompt (shell commands
		// default to "Ask"), so a batch run without this flag stalls out on its first
		// terminal tool call instead of failing loudly.
		// https://antigravity.google/docs/cli/headless
		batchModeArgs: ['--dangerously-skip-permissions'],
		jsonOutputArgs: ['--output-format', 'stream-json'],
		// `agy -p "..." --conversation <id>` resumes a specific conversation. The id
		// comes back as `conversation_id` on every stream-json event.
		resumeArgs: (sessionId: string) => ['--conversation', sessionId],
		// Read-only is a session-only permission deny list (`--settings`, never
		// saved). agy applies deny rules in every mode, including the
		// `--dangerously-skip-permissions` batch runs use, so this is CLI-enforced.
		// Verified on agy 1.5.16: reads still answer, while shell commands, file
		// writes inside and outside the workspace, and MCP calls are refused
		// ("Matches user-configured deny rule"). `--sandbox` is NOT a write fence (a
		// file-tool write outside the workspace went through), and `--mode plan`
		// still ran shell commands under skip-permissions.
		// https://antigravity.google/schemas/v1/settings.json (`permissions`)
		readOnlyArgs: ['--settings', ANTIGRAVITY_READ_ONLY_SETTINGS],
		readOnlyCliEnforced: true,
		// The same deny list with reads denied too: tab naming gets a pure text reply
		// instead of an agentic run. Appended after any read-only `--settings`, and
		// agy reads the last one (verified), so this wins where both apply.
		noToolsArgs: ['--settings', ANTIGRAVITY_NO_TOOLS_SETTINGS],
		yoloModeArgs: ['--dangerously-skip-permissions'],
		// `--add-dir` adds a folder to the workspace (repeatable), the root set the
		// terminal sandbox and workspace rules use. Reads outside the workspace
		// were already allowed, so it maps to every grant.
		additionalDirArgs: (dirs) => repeatDirFlag('--add-dir', dirsWithAnyAccess(dirs)),
		// agy has no raw-stdin prompt (`-p -` sends the literal "-"). Its stdin
		// input is one NDJSON message per turn, `--input-format stream-json`, which
		// keeps resume, permissions and models the same as `-p` (verified 1.5.16).
		// Windows hosts take every prompt this way, so the embedded Maestro system
		// prompt stays off the 32K command line.
		stdinPromptArgs: ['--input-format', 'stream-json'],
		stdinPromptEncoder: (prompt: string) =>
			`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`,
		// No working-directory flag; the CLI takes its workspace from the spawn cwd
		// (echoed back as `init.cwd`).
		workingDirArgs: undefined,
		// No attachment flag, and `--input-format stream-json` rejects any block
		// that is not text. `view_file` opens an image path named in the prompt.
		imageArgs: undefined,
		imagePromptBuilder: plainPathImagePrompt,
		modelArgs: (modelId: string) => ['--model', modelId],
		promptArgs: (prompt: string) => ['-p', prompt],
		configOptions: [
			textModelOption(
				'--model',
				'Model override (e.g., gemini-4-neon). The picker lists what `agy models` offers your account. An id with an effort suffix (gemini-4-neon-high) still works; a Reasoning Effort set below replaces its suffix. Leave empty to use the CLI default.'
			),
			{
				key: 'effort',
				type: 'select',
				label: 'Reasoning Effort',
				description:
					'How much the model should reason before responding. Each model accepts its own subset (gemini-4-neon and gemini-4-hydrogen go to xhigh; most stop at high); the orchestrators take none.',
				dynamic: true, // Read from the `agy models` effort suffixes at runtime
				// Static fallback when discovery has nothing (CLI missing or signed out).
				options: ['', 'low', 'medium', 'high', 'xhigh'],
				default: '',
				argBuilder: trimmedFlagArgBuilder('--effort'),
			},
			{
				key: 'printTimeout',
				type: 'text',
				label: 'Headless Timeout',
				description:
					'Maximum time a single headless run may take (Go duration, e.g. 30m, 2h). The CLI default of 5m cuts off longer agent runs.',
				default: '30m',
				argBuilder: trimmedFlagArgBuilder('--print-timeout'),
			},
			contextWindowOption(
				1048576,
				'Maximum context window size in tokens. Gemini 3.x models expose a 1M window.'
			),
		],
	},
	{
		id: 'qwen3-coder',
		name: 'Qwen3 Coder',
		binaryName: 'qwen',
		command: 'qwen',
		args: [],
		batchModePrefix: [],
		batchModeArgs: ['-y'],
		skipBatchModeArgsInStandardMode: true,
		jsonOutputArgs: ['--output-format', 'stream-json'],
		resumeArgs: (sessionId: string) => ['--resume', sessionId],
		// `--approval-mode plan` blocks shell commands that change state, but its file tools
		// still run when the user's settings pre-approve them, so those are excluded by name
		// (checked with qwen-code 0.33.1). Plan mode does not need `-y` to avoid hangs
		// (non-interactive runs decline a tool rather than prompt), and `-y` (YOLO) would
		// auto-approve writes. `--exclude-tools` takes a list, so keep a flag after the last one.
		readOnlyArgs: [
			'--exclude-tools=write_file',
			'--exclude-tools=edit',
			'--exclude-tools=notebook_edit',
			'--approval-mode',
			'plan',
		],
		readOnlyCliEnforced: true, // CLI enforces read-only via plan mode plus the excluded file tools
		yoloModeArgs: ['-y'],
		workingDirArgs: (dir: string) => ['--include-directories', dir],
		imageArgs: undefined,
		modelArgs: (modelId: string) => ['-m', modelId],
		promptArgs: (prompt: string) => ['-p', prompt],
		configOptions: [
			textModelOption(
				'-m',
				'Model passed to -m. Qwen Code is multi-provider, so any model id works (e.g. coder-model, qwen3-coder-plus, qwen3.5-plus, or an OpenAI-compatible id like openai/gpt-4o). Leave blank for the account/plan default.'
			),
			contextWindowOption(
				262144,
				'Maximum context window size in tokens. Qwen3-Coder supports a native 256K (262144) context window.'
			),
		],
	},
	{
		id: 'hermes',
		name: 'Hermes',
		binaryName: 'hermes',
		command: 'hermes',
		args: [],
		batchModePrefix: ['chat'],
		batchModeArgs: ['-Q', '--yolo'],
		skipBatchModeArgsInStandardMode: true,
		yoloModeArgs: ['--yolo'],
		promptArgs: (prompt: string) => ['-q', prompt],
		stdinPromptArgs: ['--query-file', '-'],
		modelArgs: (modelId: string) => ['-m', modelId],
		imageArgs: (imagePath: string) => ['--image', imagePath],
		configOptions: [
			textModelOption(
				'-m',
				'Documented Hermes model override (for example, anthropic/claude-sonnet-4-20250514). Leave empty for the CLI default.'
			),
			contextWindowOption(
				200000,
				'Fallback context window size in tokens until Hermes reports a runtime-specific value.'
			),
		],
	},
	{
		id: 'pi',
		name: 'Pi',
		binaryName: 'pi',
		command: 'pi',
		args: [],
		batchModePrefix: ['-p'],
		jsonOutputArgs: ['--mode', 'json'],
		noPromptSeparator: true,
		resumeArgs: (sessionId: string) => ['--session', sessionId],
		readOnlyArgs: ['--tools', 'read,grep,find,ls'],
		readOnlyCliEnforced: true,
		noToolsArgs: ['--no-tools'],
		modelArgs: (modelId: string) => ['--model', modelId],
		imageArgs: (imagePath: string) => [`@${imagePath}`],
		configOptions: [
			textModelOption(
				'--model',
				'Documented Pi model override (for example, claude-sonnet-4.5). Leave empty for the CLI default.'
			),
			contextWindowOption(
				200000,
				'Fallback context window size in tokens until Pi reports a runtime-specific value.'
			),
		],
	},
	{
		id: 'omp',
		name: 'Oh My Pi',
		binaryName: 'omp',
		command: 'omp',
		args: [],
		batchModePrefix: ['-p'],
		jsonOutputArgs: ['--mode', 'json'],
		// No noPromptSeparator: use Maestro's default '--' end-of-options separator
		// before the prompt. omp supports '--', so prompts beginning with '-' or
		// '---' (markdown front matter) reach the model instead of being parsed as flags.
		resumeArgs: (sessionId: string) => ['--resume', sessionId],
		readOnlyArgs: ['--tools', 'read,grep,glob'], // Read-only: restrict to read/search tools (search->grep, find->glob aliases)
		readOnlyCliEnforced: true,
		noToolsArgs: ['--no-tools'], // Tab naming disables all tools so a task-like first message yields a name, not a real agentic run (mirrors Pi)
		modelArgs: (modelId: string) => ['--model', modelId],
		workingDirArgs: (dir: string) => ['--cwd', dir],
		imageArgs: (imagePath: string) => [`@${imagePath}`],
		promptFileArgs: (promptFilePath: string) => [`@${promptFilePath}`],
		configOptions: [
			textModelOption(
				'--model',
				'Fuzzy model override passed to --model (for example, opus, gpt-5.2, or openai/gpt-5.2). Multi-provider; leave empty for the CLI default.'
			),
			{
				key: 'effort',
				type: 'select',
				label: 'Thinking Level',
				description:
					'Reasoning level passed to --thinking (off, minimal, low, medium, high, xhigh, max, auto). Leave empty for the CLI default.',
				options: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'],
				default: '',
				argBuilder: trimmedFlagArgBuilder('--thinking'),
			},
			contextWindowOption(
				200000,
				'Fallback context window size in tokens until Oh My Pi reports a runtime-specific value.'
			),
		],
	},
	OPENCODE_DEFINITION,
	// Kilo (KiloCode) is a fork of OpenCode and shares its whole CLI surface.
	{
		...OPENCODE_DEFINITION,
		id: 'kilo',
		name: 'Kilo',
		binaryName: 'kilo',
		command: 'kilo',
		defaultEnvVars: {
			KILO_CONFIG_CONTENT: OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
		},
		readOnlyEnvOverrides: {
			KILO_CONFIG_CONTENT: OPENCODE_READ_ONLY_CONFIG_CONTENT,
		},
		configOptions: OPENCODE_DEFINITION.configOptions?.map((opt) => ({ ...opt })),
		// Its models' levels are not read (`hasPerModelEffort()` is OpenCode only).
		modelEffortArgs: undefined,
	},
	{
		id: 'factory-droid',
		name: 'Factory Droid',
		binaryName: 'droid',
		command: 'droid',
		args: [], // Base args for interactive mode (none)
		requiresPty: false, // Batch mode uses child process

		// Batch mode: droid exec [options] "prompt"
		batchModePrefix: ['exec'],
		// Always skip permissions in batch mode (like Claude Code's --dangerously-skip-permissions)
		// Maestro requires full access to work properly
		batchModeArgs: ['--skip-permissions-unsafe'],
		skipBatchModeArgsInStandardMode: true,

		// JSON output for parsing
		jsonOutputArgs: ['-o', 'stream-json'],

		// Session resume: -s <id> (requires a prompt)
		resumeArgs: (sessionId: string) => ['-s', sessionId],

		// droid exec offers no file-writing tools by default. Its shell tool stays on and relies
		// on a risk label and the user's commandAllowlist, so it is disabled here. droid 1.42
		// lists this flag as --remove-tools and still accepts --disabled-tools; 0.170 accepts only
		// --disabled-tools. The `=` form keeps a user's own --disabled-tools, which adds to it.
		readOnlyArgs: ['--disabled-tools=Execute'],
		readOnlyCliEnforced: true, // exec default plus the disabled shell tool

		// YOLO mode (same as batchModeArgs, kept for explicit yoloMode requests)
		yoloModeArgs: ['--skip-permissions-unsafe'],

		// Working directory
		workingDirArgs: (dir: string) => ['--cwd', dir],

		// File/image input
		imageArgs: (imagePath: string) => ['-f', imagePath],

		// Prompt is positional argument (no separator needed)
		noPromptSeparator: true,

		// Default env vars - don't set NO_COLOR as it conflicts with FORCE_COLOR
		defaultEnvVars: {},

		// UI config options
		// Model IDs from droid CLI (exact IDs required)
		// NOTE: autonomyLevel is NOT configurable - Maestro always uses --skip-permissions-unsafe
		// which conflicts with --auto. This matches Claude Code's behavior.
		configOptions: [
			{
				key: 'model',
				type: 'select',
				label: 'Model',
				description: 'Model to use for Factory Droid',
				// Model IDs from `droid exec --help`
				options: [
					'', // Empty = use droid's default
					// OpenAI models
					'gpt-5.1',
					'gpt-5.1-codex',
					'gpt-5.1-codex-max',
					'gpt-5.2',
					// Claude models
					'claude-sonnet-4-5-20250929',
					'claude-opus-4-5-20251101',
					'claude-haiku-4-5-20251001',
					// Google models
					'gemini-3-pro-preview',
				],
				default: '', // Empty = use droid's default
				argBuilder: trimmedFlagArgBuilder('-m'),
			},
			{
				key: 'reasoningEffort',
				type: 'select',
				label: 'Reasoning Effort',
				description: 'How much the model should reason before responding',
				options: ['', 'low', 'medium', 'high'],
				default: '', // Empty = use droid's default reasoning
				argBuilder: trimmedFlagArgBuilder('-r'),
			},
			contextWindowOption(200000, 'Maximum context window in tokens (for UI display)'),
		],
	},
	{
		id: 'copilot-cli',
		name: 'Copilot-CLI',
		binaryName: 'copilot',
		command: 'copilot',
		args: [], // Base args for interactive mode (default copilot)
		requiresPty: true, // Interactive Copilot exits immediately when launched over plain pipes without a TTY
		// GitHub Copilot CLI argument builders
		// Interactive mode: copilot (default)
		// Batch mode: copilot -p "prompt" --output-format json --allow-all
		// `--allow-all` is the documented equivalent of
		// --allow-all-tools + --allow-all-paths + --allow-all-urls; required
		// for non-interactive runs so Copilot never stops to confirm.
		batchModePrefix: [], // No exec subcommand needed
		batchModeArgs: ['--allow-all'], // Unattended: full permissions (tools + paths + urls)
		jsonOutputArgs: ['--output-format', 'json'], // JSONL output
		resumeArgs: (sessionId: string) => [`--resume=${sessionId}`], // Resume with session ID (--continue or --resume=sessionId)
		readOnlyArgs: [
			'--allow-tool=read,url',
			'--deny-tool=write,shell,memory,github',
			'--no-ask-user',
		], // Enforce read-only by denying write/shell/memory/github actions at the Copilot CLI layer
		readOnlyCliEnforced: true, // CLI-enforced via explicit tool permission rules
		// `--add-dir <directory>` adds a dir to Copilot's allowed list (read + write),
		// repeatable. Same coarseness caveat as Claude Code.
		additionalDirArgs: (dirs) => repeatDirFlag('--add-dir', dirsWithAnyAccess(dirs)),
		modelArgs: (modelId: string) => ['--model', modelId], // Model selection
		yoloModeArgs: ['--allow-all'], // Full permissions (same as batchModeArgs; Copilot treats --yolo as an alias)
		imagePromptBuilder: (imagePaths: string[]) =>
			imagePaths.length > 0
				? `Use these attached images as context:\n${imagePaths.map((imagePath) => `@${imagePath}`).join('\n')}\n\n`
				: '',
		promptArgs: (prompt: string) => ['-p', prompt], // Batch mode prompt arg
		// Agent-specific configuration options
		//
		// Deliberately omitted: --autopilot, --allow-all-paths, --allow-all-urls,
		// --experimental, --screen-reader. The batch path always runs with
		// --allow-all so path/url toggles are moot, and --autopilot is an
		// interactive-mode follow-up behavior that has no effect on -p runs.
		// Experimental/screen-reader are user preferences rather than agent
		// config and can be set via Custom CLI Args if needed.
		configOptions: [
			textModelOption(
				'--model',
				'Model to use. Pickable from models.dev catalog or type a custom model name. Leave empty for default.'
			),
			contextWindowOption(
				200000,
				'Maximum context window size in tokens. Required for context usage display. Varies by model.'
			),
			{
				key: 'reasoningEffort',
				type: 'select',
				label: 'Reasoning Effort',
				description:
					'Reasoning budget for models that support it (GPT-5 Codex, o-series). ' +
					'Leave empty to use the model default. Non-reasoning models ignore this flag.',
				options: ['', 'low', 'medium', 'high', 'xhigh'],
				default: '',
				argBuilder: trimmedFlagArgBuilder('--reasoning-effort'),
			},
		],
	},
	{
		id: 'grok',
		name: 'Grok CLI',
		binaryName: 'grok',
		command: 'grok',
		args: [], // Base args for interactive mode (default grok TUI)
		requiresPty: false, // Headless prompt-file turns work over plain pipes
		// Known limitation: like Codex, Maestro drives grok in batch mode only
		// (--prompt-file per turn, --resume to chain turns). There is no interactive
		// PTY integration - the grok TUI is not wired into Maestro's terminal
		// (capabilities: requiresPromptToStart: true).
		//
		// Legacy flags were checked against v0.2.93; prompt-file syntax follows the
		// pinned grok source (`--prompt-file <path>` per turn), pending binary qualification.
		batchModePrefix: [], // No subcommand needed; --prompt-file selects headless input
		// YOLO required by Maestro, mirroring Claude Code's --dangerously-skip-permissions.
		// --always-approve (boolean auto-approve), NOT ['--permission-mode',
		// 'bypassPermissions'], for two reasons (same pattern as Copilot's --allow-all):
		// 1. grok's clap hard-errors on a repeated --permission-mode ("cannot be
		//    used multiple times"), so batchModeArgs carrying the flag would crash
		//    read-only CLI runs where readOnlyArgs adds --permission-mode plan
		//    (the CLI spawner keeps non-yolo batch args in read-only mode).
		// 2. Cue spawns set yoloMode alongside batch mode, and buildAgentArgs'
		//    flag dedup would collapse a repeated value-flag pair into a stray
		//    positional ("bypassPermissions") that grok parses as a prompt; a
		//    boolean flag dedups cleanly.
		// Keep batchModeArgs === yoloModeArgs so the CLI read-only filter strips it.
		batchModeArgs: ['--always-approve'],
		skipBatchModeArgsInStandardMode: true,
		jsonOutputArgs: ['--output-format', 'streaming-json'], // JSONL event stream on stdout
		// --json-schema implies --output-format json, so it is a utility-turn
		// candidate only; --rules and --system-prompt-override are not emitted
		// either (GROK_CAPABILITY_EVIDENCE.flagDecisions).
		promptArgs: (prompt: string) => ['-p', prompt], // Single-turn headless prompt
		// The shared planner selects this ahead of argv/stdin on every host.
		// Lowercase .json ACP text blocks preserve whitespace; plain files trim it.
		promptFile: {
			format: 'acp-json',
			exclusivePromptFlags: ['-p', '--single', '--prompt-json', '--prompt-file'],
		},
		promptFileArgs: (filePath: string) => ['--prompt-file', filePath],
		resumeArgs: (sessionId: string) => ['--resume', sessionId], // Resume by session UUID
		// Plan mode alone is not enough for non-interactive read-only runs:
		// headless grok answers every permission prompt with "cancelled" (there
		// is no TTY to ask) and a cancelled prompt KILLS THE WHOLE TURN, so a
		// consult whose shell command was classified non-read-only died
		// mid-answer with its preamble delivered as the "result". A --deny RULE
		// resolves by policy without ever prompting: the tool call fails, the
		// denial feeds back to the model, and the turn continues on read_file/
		// grep/list_dir. Deny rules take precedence over plan mode's read-only
		// auto-allow, so read-only shell commands are lost too - the cost of a
		// turn that always survives (verified live on grok 1.0.5).
		// None of this is a filesystem sandbox. 1.0.70's built-in `--sandbox
		// read-only` is one, but is deliberately absent: a session keeps the
		// profile it started with and grok refuses a resume that names another,
		// so it would break switching a tab between read-only and the other
		// modes (GROK_CAPABILITY_EVIDENCE.flagDecisions).
		readOnlyArgs: ['--permission-mode', 'plan', '--deny', 'Bash(*)'],
		// Inherited vendor configuration off: a default, so a user's
		// own per-agent var can opt a cell back in, and a read-only override, so
		// a read-only turn never runs with Claude's or Cursor's hooks, MCP
		// servers or skills whatever the user set.
		defaultEnvVars: { ...GROK_COMPAT_ISOLATION_ENV_VARS },
		readOnlyEnvOverrides: { ...GROK_COMPAT_ISOLATION_ENV_VARS },
		readOnlyCliEnforced: true, // CLI enforces read-only via --permission-mode plan + --deny
		// No noToolsArgs (tab naming falls back to the same graceful path as
		// Codex/Copilot: batch mode + readOnlyArgs). Verified live on v0.2.93:
		// grok has no reliable "disable ALL tools" switch. `--tools ""` is
		// treated as unset (the write tool still ran), and `--disallowed-tools`
		// works per-tool but silently accepts unknown names while the built-in
		// list is undocumented, ~31 names, and version-dependent - a hard-coded
		// list would silently rot, and MCP-provided tools are outside its reach.
		// Do not add noToolsArgs unless grok ships a verified all-off flag.
		yoloModeArgs: ['--always-approve'],
		workingDirArgs: (dir: string) => ['--cwd', dir], // Set working directory
		// Intentionally no additionalDirArgs: --cwd selects the workspace and
		// --allow/--deny control tool approval, neither grants additional roots.
		// GROK_DIRECTORY_GRANT_SUPPORT records the unqualified CLI mechanism and
		// unsupported ACP resume roots separately from the false public capability.
		// The launch planner refuses explicit grants; never substitute prompt paths.
		// Legacy path-mention builder. Explicit file plans require admitted ACP
		// image blocks and refuse without them; they never fall back to tool reads.
		imagePromptBuilder: plainPathImagePrompt,
		// modelArgs and configOptions.model.argBuilder both emit -m; trim both
		// so desktop spawn and settings UI stay aligned.
		modelArgs: trimmedFlagArgBuilder('-m'),
		// Agent-specific configuration options shown in UI
		configOptions: [
			textModelOption(
				'-m',
				'Model from the selected account catalog. Leave empty to inherit the CLI default; unavailable discovery keeps an explicit selection.'
			),
			{
				key: 'reasoningEffort',
				type: 'text',
				label: 'Reasoning Effort',
				description:
					'Leave empty to inherit the selected model default. Effort levels depend on its advertised menu; none requires verified support for the selected model.',
				// Final composition validates model and effort together, after custom
				// arguments are joined. A scalar builder cannot authorize none or
				// detect a conflicting native alias on its own.
				default: '',
				argBuilder: trimmedFlagArgBuilder('--reasoning-effort'),
			},
			contextWindowOption(
				0,
				'Context window override for the selected model. Leave at 0 when unknown.'
			),
		],
	},
	{
		// Any agent that speaks the Agent Client Protocol over stdio. It has no
		// program of its own: `customPath` on the agent names the executable and
		// `customArgs` holds its launch arguments, so the names below stay empty
		// and detection probes nothing (see `hasOwnBinary`). A name here would run
		// an unrelated program that happens to be on PATH.
		//
		// The other fields stay unset on purpose. There is no CLI turn to build
		// arguments for: the prompt, images, model, permission mode and resume all
		// travel over the protocol.
		id: 'acp',
		name: 'ACP Agent',
		binaryName: '',
		command: '',
		args: [],
		configOptions: [
			contextWindowOption(
				0,
				'Fallback context window size in tokens until the agent reports its own. Leave at 0 when unknown.'
			),
		],
	},
];

/**
 * Whether the provider runs a program of its own, which detection can look for.
 * False only for `acp`, whose command each agent supplies.
 */
export function hasOwnBinary(definition: Pick<AgentDefinition, 'binaryName'>): boolean {
	return definition.binaryName !== '';
}

/**
 * Get an agent definition by ID (without runtime detection state)
 */
export function getAgentDefinition(agentId: string): AgentDefinition | undefined {
	return AGENT_DEFINITIONS.find((def) => def.id === agentId);
}

/**
 * Get all agent IDs
 */
export function getAgentIds(): string[] {
	return AGENT_DEFINITIONS.map((def) => def.id);
}

/**
 * Get all visible (non-hidden) agent definitions
 */
export function getVisibleAgentDefinitions(): AgentDefinition[] {
	return AGENT_DEFINITIONS.filter((def) => !def.hidden);
}
