/**
 * Shell and Logging settings metadata.
 *
 * Part of the settingsMetadata.ts domain-file split, mirroring the
 * settingsStore.ts slice decomposition (see settingsAnnotatorSlice.ts
 * for that pattern).
 */

import path from 'path';
import { isWindows } from './platformDetection';
import { MAX_ENTRIES_PER_SESSION } from './history';
import type { SettingMetadata } from './settingsMetadata';

function getDefaultShell(): string {
	if (isWindows()) {
		return 'powershell';
	}
	const shellPath = process.env.SHELL;
	if (shellPath) {
		const shellName = path.basename(shellPath);
		if (['bash', 'zsh', 'fish', 'sh', 'tcsh'].includes(shellName)) {
			return shellName;
		}
	}
	return 'bash';
}

export const CORE_SETTINGS_METADATA: Record<string, SettingMetadata> = {
	// --- Refusal side-step ---
	// See src/shared/refusalSideStep.ts.
	refusalSideStepEnabled: {
		description:
			"When a model refuses a chat message, delete the message and the refusal from the conversation, ask the Model Map's Refusal models the same thing, in order until one answers. A Claude Code tab then stays on that model until you pick another one, unless only part of the conversation went or the model belongs to another provider. A turn with no chat tab (Auto Run, goal runs, Cue, consults, group chats, maestro-cli) is run again on the Refusal models in the same order, and on the agent's own model if they all fail. Works with Claude Code agents. Also checks finished replies for a step the model declined in words, on a model on this machine, and offers to ask the Refusal model for that step. Does nothing until a Refusal model is set with `maestro-cli models map refusal <model>`.",
		type: 'boolean',
		default: false,
		category: 'advanced',
	},
	refusalSideStepContext: {
		description:
			"How much of the conversation goes to a Refusal model with a refused message. 'auto' resumes the whole conversation when it fits that model's window and sends only the relevant part, without secrets, when it does not. 'relevant' always sends only the relevant part.",
		type: 'string',
		default: 'auto',
		category: 'advanced',
	},
	refusalDeclinedStep: {
		description:
			"What happens when a finished reply declines one step in words, with refusalSideStepEnabled on. 'offer' puts a card under the reply and sends nothing until you do. 'ask' sends that step to a Refusal model at once, in a chat tab with no newer message and in a `maestro-cli send`, payments included. The Refusal model works with the agent's own tools and permissions.",
		type: 'string',
		default: 'offer',
		category: 'advanced',
	},
	// --- Model Map ---
	// The Agent and Housekeeping models System Two tasks point at. Null reads
	// the old utilitySource / utilityAgentId / utilityModelId into the
	// Housekeeping slot, so an existing setup keeps working unchanged.
	// --- Auto Drive on a headless host ---
	// See src/shared/maestro-lib/runtime/auto-drive.ts. The desktop app does not read it.
	hostAutoDriveEnabled: {
		description:
			'On a headless host (`maestro-cli host`): answer the finished turns of agents that have Auto Drive on, with no desktop connected. Off, those turns wait for a connected desktop or for you. The desktop app ignores it. Set it with `maestro-cli host auto-drive on`.',
		type: 'boolean',
		default: false,
		category: 'advanced',
	},
	modelMap: {
		description:
			"The Model Map: { agent, housekeeping, refusal }. System Two tasks inherit the first two through the agent-model and housekeeping-model assignments; refusal is a list, the models a refused message is asked again on, in order, when refusalSideStepEnabled is on. Each slot, and each entry of that list, is { type: 'provider', agentId?, modelId? } (no agentId follows the session's provider; modelId overrides that agent's model), { type: 'local', modelId }, or { type: 'endpoint', endpointId, model }. Housekeeping also runs context grooming when it is a provider. Set a slot with `maestro-cli models map` and the list with `maestro-cli models refusal`.",
		type: 'object',
		default: null,
		category: 'advanced',
	},
	// --- Primary Agent (#2050) ---
	// The default receiver of the user's input. Grants nothing: peer access to
	// the primary agent stays explicit. See src/shared/primaryAgent.ts.
	primaryAgentId: {
		description:
			'Id of the Primary Agent: the agent that features such as Quick Chat use when you name no agent. Each feature can still override it. It grants no peer access. When null, no Primary Agent is set. `settings set primaryAgentId` also accepts an agent name or a partial id.',
		type: 'string',
		default: null,
		category: 'advanced',
	},
	allowConcurrentSend: {
		description:
			'Allow `maestro-cli dispatch --force` to write into a tab that is itself mid-turn. Off by default because two answers interleave in one conversation. An idle tab of a busy agent needs no setting: it runs its own turn in parallel.',
		type: 'boolean',
		default: false,
		category: 'advanced',
	},

	// --- Shell ---
	defaultShell: {
		description:
			'Default shell for terminal sessions. Auto-detected from $SHELL on Unix, PowerShell on Windows.',
		type: 'string',
		default: getDefaultShell(),
		category: 'shell',
	},
	customShellPath: {
		description: 'Custom path to shell binary. Overrides defaultShell when set.',
		type: 'string',
		default: '',
		category: 'shell',
	},
	shellArgs: {
		description: 'Additional arguments passed to the shell on startup.',
		type: 'string',
		default: '',
		category: 'shell',
	},
	shellEnvVars: {
		description:
			'Extra environment variables injected into shell sessions. Object mapping names to values.',
		type: 'object',
		default: {},
		category: 'shell',
	},
	shellEnvVarsDisabled: {
		description:
			'Parked environment variables the user switched off in Settings. Same shape as shellEnvVars, but never injected into any process - the editor keeps them here so a variable can be turned back on without retyping it.',
		type: 'object',
		default: {},
		category: 'shell',
	},
	ghPath: {
		description: 'Custom path to the GitHub CLI (gh) binary.',
		type: 'string',
		default: '',
		category: 'shell',
	},

	mediaModelDirectory: {
		description:
			'Absolute directory containing local multilingual Whisper ggml-<model>.bin files for host media tools. Takes precedence over MAESTRO_MEDIA_MODEL_DIR; empty uses that environment fallback. Changes apply without restart.',
		type: 'string',
		default: '',
		category: 'integrations',
	},

	// --- Logging ---
	logLevel: {
		description: 'Minimum log level for the system log viewer. Values: debug, info, warn, error.',
		type: 'string',
		default: 'info',
		category: 'logging',
	},
	maxLogBuffer: {
		description:
			'Maximum number of entries kept per agent in History, and in memory for the system log viewer. Values: 1000, 5000, 10000, 25000, 50000.',
		type: 'number',
		default: MAX_ENTRIES_PER_SESSION,
		category: 'logging',
	},
	maxOutputLines: {
		description: 'Maximum lines of agent output displayed per message before truncation.',
		type: 'number',
		default: Infinity,
		category: 'logging',
	},
	logViewerSelectedLevels: {
		description: 'Which log levels are visible in the log viewer filter.',
		type: 'array',
		default: ['debug', 'info', 'warn', 'error', 'toast'],
		category: 'logging',
	},
};
