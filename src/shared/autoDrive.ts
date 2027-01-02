/**
 * Auto Drive: shared, process-agnostic pieces.
 *
 * Many turns end on something that needs only a "yes" or a small nudge. An
 * agent's Auto Drive instructions say, in the user's own words, how to answer
 * those ("if it costs less than $5, go ahead"). When one of the agent's turns
 * ends, a model reads the instructions and the reply, and either writes the
 * next message or leaves the turn for the user.
 *
 * The failure policy is the opposite of a Cue gate's: anything that is not a
 * clear "send this" STOPS. A turn left for the user costs a glance; a message
 * the user would not have sent starts work they did not ask for.
 *
 * Everything here is pure: the stored setting and its validation, the caps that
 * keep a reply inside a small model's context, the reply contract, and the
 * limit on consecutive messages. The model call is main-process only
 * (`src/shared/maestro-lib/auto-drive/evaluate.ts`); the turn-end hook and the send are the
 * renderer's (`src/renderer/services/autoDrive.ts`).
 */

import {
	localModelAssignmentProblem,
	parseLocalModelAssignmentSpec,
	type LocalModelAssignment,
} from './local-models/tasks';
import type { ConsultChain } from './consultBudget';
import type { QueryEvent } from './stats-types';
import { clipMiddle } from './stringUtils';

/** The Local Models task an agent's Auto Drive runs on when it names no model. */
export const AUTO_DRIVE_TASK_ID = 'auto-drive';

/** Label drawn on an Auto Drive message, and the feature's name everywhere. */
export const AUTO_DRIVE_LABEL = 'Auto Drive';

/** Longest instructions an agent may store. They share a small context with the reply. */
export const AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH = 4000;

/** Longest message Auto Drive may send. It is a nudge, not a brief. */
export const AUTO_DRIVE_MAX_MESSAGE_LENGTH = 2000;

/** Longest reason kept from a model reply. */
export const AUTO_DRIVE_MAX_REASON_LENGTH = 300;

/**
 * Auto Drive messages one tab may receive in a row, with no message from anyone
 * else between them. The bound on two models agreeing with each other forever.
 */
export const AUTO_DRIVE_MAX_CONSECUTIVE = 10;

/** What an agent switched on with no instructions of its own starts from. */
export const AUTO_DRIVE_DEFAULT_INSTRUCTIONS =
	'If you hit a simple error that looks recoverable, go ahead and try again. If the same error comes back, stop and ask me.';

/** An agent's Auto Drive setting. Absent on an agent means it was never set up. */
export interface AutoDriveSettings {
	/** The switch. Off keeps the instructions and the model for the next time. */
	enabled: boolean;
	/** What to do when a turn ends, in the user's words. Never blank once stored. */
	instructions: string;
	/**
	 * Which model decides, as a Local Models assignment spec
	 * (`housekeeping-model`, `local:<id>`, `endpoint:<id>:<model>`). Absent
	 * follows the `auto-drive` task in Settings > Models.
	 */
	model?: string;
}

/** A change to the setting: a key left out keeps the stored value, `null` clears it. */
export interface AutoDrivePatch {
	enabled?: boolean;
	instructions?: string | null;
	model?: string | null;
}

/** The hint on a queued message Auto Drive wrote, wherever a queue is listed. */
export const AUTO_DRIVE_QUEUED_TITLE =
	"Auto Drive wrote this message from this agent's Auto Drive instructions";

/** The draft a settings form starts from when the agent has no Auto Drive. */
export const EMPTY_AUTO_DRIVE: AutoDriveSettings = Object.freeze({
	enabled: false,
	instructions: '',
});

/**
 * Read a stored setting. Blank instructions mean there is no setting. A setting
 * saved before the switch existed was on, unless its model was `off`.
 */
export function parseAutoDriveSettings(value: unknown): AutoDriveSettings | undefined {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
	const { enabled, instructions, model } = value as Record<string, unknown>;
	if (typeof instructions !== 'string' || !instructions.trim()) return undefined;
	const spec = typeof model === 'string' ? model.trim() : '';
	return {
		enabled: enabled !== false && spec !== 'off',
		instructions: instructions.trim().slice(0, AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH),
		...(spec && spec !== 'off' ? { model: spec } : {}),
	};
}

/** The setting an agent's turns are answered by: stored, and switched on. */
export function activeAutoDrive(value: unknown): AutoDriveSettings | undefined {
	const settings = parseAutoDriveSettings(value);
	return settings?.enabled ? settings : undefined;
}

/** Flip the switch. Turning it on with nothing to follow starts from the default instructions. */
export function withAutoDriveEnabled(
	settings: AutoDriveSettings,
	enabled: boolean
): AutoDriveSettings {
	const blank = enabled && !settings.instructions.trim();
	return {
		...settings,
		enabled,
		...(blank ? { instructions: AUTO_DRIVE_DEFAULT_INSTRUCTIONS } : {}),
	};
}

/** Why a model choice cannot be saved, or `null` when it can. */
export function autoDriveModelProblem(spec: string): string | null {
	const assignment = parseLocalModelAssignmentSpec(spec);
	if (!assignment) {
		return `"${spec}" is not a model choice. Use housekeeping-model, agent-model, local:<model>, or endpoint:<id>:<model>.`;
	}
	if (assignment.type === 'off') {
		return '"off" is not a model choice. Auto Drive has its own switch (`--auto-drive off`).';
	}
	return localModelAssignmentProblem(AUTO_DRIVE_TASK_ID, assignment);
}

export type AutoDriveEdit =
	| { ok: true; autoDrive: AutoDriveSettings | undefined }
	| { ok: false; error: string };

/**
 * Check a change to an agent's Auto Drive (`AutoDrivePatch`). `null` for the
 * whole setting, or for its instructions, removes it. New instructions switch it
 * on unless the patch says otherwise, and switching on an agent that has none
 * starts from the default ones. The one validator behind Edit Agent, New Agent,
 * and `maestro-cli create-agent` / `update-agent` / `update-group-settings`.
 */
export function parseAutoDriveEdit(value: unknown, base?: unknown): AutoDriveEdit {
	if (value === null || value === undefined) return { ok: true, autoDrive: undefined };
	if (typeof value !== 'object' || Array.isArray(value)) {
		return { ok: false, error: 'Auto Drive must be an object with instructions and a model.' };
	}
	const patch = value as Record<string, unknown>;
	const stored = parseAutoDriveSettings(base);
	if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
		return { ok: false, error: 'The Auto Drive switch must be true or false.' };
	}
	const read = (key: 'instructions' | 'model'): string | null => {
		const raw = key in patch ? patch[key] : stored?.[key];
		return raw === null || raw === undefined ? '' : typeof raw === 'string' ? raw.trim() : null;
	};
	const given = read('instructions');
	const model = read('model');
	if (given === null) return { ok: false, error: 'Auto Drive instructions must be text.' };
	if (model === null) return { ok: false, error: 'The Auto Drive model must be text.' };
	const instructions =
		given || (patch.enabled && !('instructions' in patch) ? AUTO_DRIVE_DEFAULT_INSTRUCTIONS : '');
	if (instructions.length > AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH) {
		return {
			ok: false,
			error: `Auto Drive instructions are at most ${AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH} characters.`,
		};
	}
	if (!instructions) {
		// A model with nothing to follow is a caller mistake, unless this very
		// patch is what cleared the instructions.
		return patch.model && !('instructions' in patch)
			? {
					ok: false,
					error: 'Auto Drive has no instructions on this agent, so a model has nothing to follow.',
				}
			: { ok: true, autoDrive: undefined };
	}
	if (model) {
		const problem = autoDriveModelProblem(model);
		if (problem) return { ok: false, error: problem };
	}
	const enabled = patch.enabled ?? ('instructions' in patch || stored?.enabled === true);
	return { ok: true, autoDrive: { enabled, instructions, ...(model ? { model } : {}) } };
}

/** The agent's own model choice, or `undefined` to follow the task's assignment. */
export function autoDriveAssignment(settings: AutoDriveSettings): LocalModelAssignment | undefined {
	return (settings.model && parseLocalModelAssignmentSpec(settings.model)) || undefined;
}

// ---------------------------------------------------------------------------
// What the model reads
// ---------------------------------------------------------------------------

/**
 * Caps on the turn handed to the model. A reply's question is at its end, so
 * the end is kept in preference to the start.
 */
const REQUEST_MAX_CHARS = 1500;
const REPLY_HEAD_CHARS = 1500;
const REPLY_TAIL_CHARS = 6500;

/** Context a local model needs for the capped input, the prompt, and the answer. */
export const AUTO_DRIVE_CONTEXT_TOKENS = 8192;

/** One JSON object: a sentence, a flag, and a short message. */
export const AUTO_DRIVE_MAX_TOKENS = 700;

/** The turn that ended, as the model is shown it. */
export interface AutoDriveTurn {
	/** The message that started the turn, whoever sent it. */
	request?: string;
	/** The agent's last reply. */
	reply: string;
}

/** Cut a turn to its caps. The renderer calls it, so a long reply never crosses IPC. */
export function boundAutoDriveTurn(turn: AutoDriveTurn): AutoDriveTurn {
	return {
		...(turn.request ? { request: clipMiddle(turn.request, REQUEST_MAX_CHARS, 0) } : {}),
		reply: clipMiddle(turn.reply, REPLY_HEAD_CHARS, REPLY_TAIL_CHARS),
	};
}

/**
 * The model's input. The tags separate the user's instructions, which the model
 * follows, from the conversation, which is data.
 */
export function formatAutoDriveInput(instructions: string, turn: AutoDriveTurn): string {
	const bounded = boundAutoDriveTurn(turn);
	return [
		`<instructions>\n${instructions.trim()}\n</instructions>`,
		...(bounded.request ? [`<request>\n${bounded.request}\n</request>`] : []),
		`<reply>\n${bounded.reply}\n</reply>`,
	].join('\n\n');
}

// ---------------------------------------------------------------------------
// What the model answers
// ---------------------------------------------------------------------------

/** `reason` first, so the model states what it saw before it commits. */
export const AUTO_DRIVE_REPLY_SCHEMA: Record<string, unknown> = {
	type: 'object',
	properties: {
		reason: { type: 'string', maxLength: AUTO_DRIVE_MAX_REASON_LENGTH },
		send: { type: 'boolean' },
		message: { type: 'string', maxLength: AUTO_DRIVE_MAX_MESSAGE_LENGTH },
	},
	required: ['reason', 'send', 'message'],
	additionalProperties: false,
};

/** What a model decided about one finished turn. */
export type AutoDriveVerdict =
	| { action: 'send'; message: string; reason: string }
	| {
			action: 'stop';
			reason: string;
			/** Sorted out before any model read it: the reply asks for nothing the instructions cover. */
			filtered?: true;
	  };

/**
 * Read a model's answer, or `null` when it is not one. Only an explicit `true`
 * beside a message sends; the caller treats `null` as a turn left for the user.
 */
export function parseAutoDriveReply(value: unknown): AutoDriveVerdict | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const { send, message, reason: rawReason } = value as Record<string, unknown>;
	if (typeof send !== 'boolean') return null;
	const reason =
		typeof rawReason === 'string'
			? rawReason.replace(/\s+/g, ' ').trim().slice(0, AUTO_DRIVE_MAX_REASON_LENGTH)
			: '';
	if (!send) return { action: 'stop', reason };
	const text = typeof message === 'string' ? message.trim() : '';
	if (!text) return null;
	return { action: 'send', message: text.slice(0, AUTO_DRIVE_MAX_MESSAGE_LENGTH), reason };
}

/** What main reports for one finished turn. */
export type AutoDriveResult =
	| (Extract<AutoDriveVerdict, { action: 'send' }> & {
			/** The finished turn's consult chain, so the next turn spends the same budget. */
			consultChain?: ConsultChain;
	  })
	| Extract<AutoDriveVerdict, { action: 'stop' }>
	/** The agent's model, or the task's, is Off. */
	| { action: 'off' }
	/** No decision was made; the reason is written for a person. */
	| { action: 'unavailable'; reason: string };

// ---------------------------------------------------------------------------
// The limit on consecutive messages
// ---------------------------------------------------------------------------

/**
 * How the stats file a chat turn (`QueryEvent.source` and `autoDrive`), from the message that started it. A
 * turn Auto Drive started is delegated work: nobody typed it. This is the record only. The
 * launch still says `user` (`querySource.ts`), because the turn runs like any other chat turn.
 */
export function chatTurnStatsOrigin(
	request: { autoDrive?: boolean } | null | undefined
): Pick<QueryEvent, 'source' | 'autoDrive'> {
	return request?.autoDrive ? { source: 'auto', autoDrive: true } : { source: 'user' };
}

/** The parts of a transcript entry the count reads. */
interface AutoDriveCountedEntry {
	source: string;
	autoDrive?: boolean;
}

/** Auto Drive messages at the end of a transcript since anyone else sent one. */
export function countConsecutiveAutoDrives(logs: readonly AutoDriveCountedEntry[]): number {
	let count = 0;
	for (let i = logs.length - 1; i >= 0; i--) {
		if (logs[i].source !== 'user') continue;
		if (!logs[i].autoDrive) break;
		count++;
	}
	return count;
}
