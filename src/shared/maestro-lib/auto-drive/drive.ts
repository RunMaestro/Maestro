/**
 * Auto Drive's loop: what happens when a turn of an agent that has it on ends.
 *
 * It decides whether the turn is Auto Drive's to answer, asks for a decision,
 * looks again before it sends (the user may have written meanwhile), and says
 * what became of the turn. The host owns the tab: how a finished turn is read,
 * which model decides, how a message is sent, and what the user is shown.
 *
 * No Node here: the desktop runs it in a renderer.
 */

import {
	AUTO_DRIVE_LABEL,
	AUTO_DRIVE_MAX_CONSECUTIVE,
	type AutoDriveResult,
	type AutoDriveSettings,
	type AutoDriveTurn,
} from '../../autoDrive';
import { findHeldQuestion } from '../../autorunMarkers';
import { ipcErrorMessage } from '../../serializeError';
import type { AutoDriveOutcome } from '../../stats-types';

const LOG_CONTEXT = '[AutoDrive]';

/** The finished turn Auto Drive may answer, read off a tab at rest. */
export interface DrivableTurn {
	agentId: string;
	tabId: string;
	settings: AutoDriveSettings;
	/** The message that started the turn. The answer is dropped once it is not the last one. */
	requestId: string;
	turn: AutoDriveTurn;
	/**
	 * Everything the agent said in the turn, in full. A question held for the user
	 * is looked for here: `turn.reply` is the last answer alone, and may be cut.
	 */
	said: readonly string[];
	/** How many messages in a row Auto Drive has sent on the tab. */
	sentInARow: number;
}

export type AutoDriveSend = Extract<AutoDriveResult, { action: 'send' }>;

export interface AutoDriveHost<T extends DrivableTurn = DrivableTurn> {
	/**
	 * The turn a tab came to rest on, or `null` when it is not Auto Drive's to
	 * answer: the setting is off, more work is queued, or there is no finished turn
	 * of the user's to read.
	 */
	read(agentId: string, tabId: string): T | null;
	/** Ask the model. A failure may throw: the turn then waits for the user. */
	decide(turn: T): Promise<AutoDriveResult>;
	/** Queue the answer on the tab. False when it was not taken. */
	send(turn: T, answer: AutoDriveSend): boolean | Promise<boolean>;
	/** A `send` decision came to nothing: whoever waits on the tab need not. */
	release(turn: T): void;
	/** Tell the user why Auto Drive did not answer. */
	notify(turn: T, title: string, message: string): void;
	/** Count the turn for the usage statistics. */
	count(turn: T, outcome: AutoDriveOutcome): void;
	log: {
		info(message: string, context?: string, data?: unknown): void;
		error(message: string, context?: string, data?: unknown): void;
	};
}

export interface AutoDriver {
	/** Decide a finished turn and send the answer. The caller does not wait. */
	turnFinished(agentId: string, tabId: string): Promise<void>;
}

export function createAutoDriver<T extends DrivableTurn>(host: AutoDriveHost<T>): AutoDriver {
	/**
	 * The reason last shown per agent. A model that is down fails at the end of every
	 * turn, and one notice says it; the next decision clears it.
	 */
	const shownProblems = new Map<string, string>();

	/** What became of the turn, or `null` when Auto Drive's model is Off and it never looked. */
	async function drive(ended: T): Promise<AutoDriveOutcome | null> {
		const { agentId, tabId } = ended;
		for (const text of ended.said) {
			const held = findHeldQuestion(text);
			if (!held) continue;
			host.log.info('Question held for the user', LOG_CONTEXT, {
				agentId,
				tabId,
				reason: held.reason,
			});
			return 'held';
		}
		if (ended.sentInARow >= AUTO_DRIVE_MAX_CONSECUTIVE) {
			host.notify(
				ended,
				`${AUTO_DRIVE_LABEL} paused`,
				`It sent ${AUTO_DRIVE_MAX_CONSECUTIVE} messages in a row. Send one yourself to let it continue.`
			);
			return 'limit';
		}

		let result: AutoDriveResult;
		try {
			result = await host.decide(ended);
		} catch (error) {
			host.log.error('Turn not checked', LOG_CONTEXT, error);
			result = { action: 'unavailable', reason: ipcErrorMessage(error) };
		}

		if (result.action === 'unavailable') {
			if (shownProblems.get(agentId) !== result.reason) {
				shownProblems.set(agentId, result.reason);
				host.notify(ended, `${AUTO_DRIVE_LABEL} could not read the reply`, result.reason);
			}
			return 'unavailable';
		}
		shownProblems.delete(agentId);
		if (result.action === 'off') return null;
		if (result.action === 'stop') return result.filtered ? 'no-question' : 'left';

		const now = host.read(agentId, tabId);
		const untouched =
			now?.requestId === ended.requestId &&
			now.settings.instructions === ended.settings.instructions &&
			now.settings.model === ended.settings.model;
		if (untouched && (await host.send(ended, result))) return 'sent';
		host.release(ended);
		return 'superseded';
	}

	return {
		async turnFinished(agentId, tabId) {
			const ended = host.read(agentId, tabId);
			if (!ended) return;
			const outcome = await drive(ended);
			if (outcome) host.count(ended, outcome);
		},
	};
}
