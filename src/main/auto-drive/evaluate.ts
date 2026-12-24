/**
 * Auto Drive's decision: read a finished turn against an agent's instructions.
 *
 * The model is the agent's own choice, else the `auto-drive` Local Models task.
 * A local model or an endpoint answers through the task router. A Model Map slot
 * left on a provider answers as one cheap, tool-less turn of that provider, the
 * way tab naming and AI command mode do.
 *
 * A reply that plainly reports finished work never reaches the model
 * (`shared/autoDrivePrefilter.ts`), unless the filter written from the agent's
 * instructions says they act on it (`filter-store.ts`). Everything the sorting is
 * unsure of does.
 *
 * Nothing here falls back: a model that cannot answer is `unavailable`, with a
 * reason a person can act on, and the turn waits for the user. An answer that is
 * not a clear decision stops for the same reason (see `shared/autoDrive.ts`).
 */

import {
	AUTO_DRIVE_CONTEXT_TOKENS,
	AUTO_DRIVE_LABEL,
	AUTO_DRIVE_MAX_TOKENS,
	AUTO_DRIVE_REPLY_SCHEMA,
	AUTO_DRIVE_TASK_ID,
	autoDriveAssignment,
	formatAutoDriveInput,
	parseAutoDriveReply,
	type AutoDriveSettings,
	type AutoDriveTurn,
	type AutoDriveVerdict,
} from '../../shared/autoDrive';
import { prefilterAutoDriveReply } from '../../shared/autoDrivePrefilter';
import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';
import { answerHelperTask } from '../local-models/helper-answer';
import type { ProviderAnswerDependencies } from '../local-models/provider-answer';
import { getPrompt } from '../prompt-manager';
import { logger } from '../utils/logger';
import { getAutoDriveFilters } from './filter-store';

const LOG_CONTEXT = '[AutoDrive]';

/** Long enough for a cold local model to load and read a long reply. */
export const AUTO_DRIVE_TIMEOUT_MS = 2 * 60 * 1000;

export interface AutoDriveRequest {
	agentId: string;
	settings: AutoDriveSettings;
	turn: AutoDriveTurn;
	launch: HelperTurnLaunch;
}

export type AutoDriveDecision =
	| AutoDriveVerdict
	| { action: 'off' }
	| { action: 'unavailable'; reason: string };

/**
 * Decide one finished turn. Throws only for an unclassified failure inside the
 * model engine, which is a bug (see `runLocalTask`).
 */
export async function evaluateAutoDrive(
	request: AutoDriveRequest,
	deps: ProviderAnswerDependencies
): Promise<AutoDriveDecision> {
	const { agentId, settings, turn, launch } = request;
	const filters = getAutoDriveFilters();
	const own = await filters.compiled(settings.instructions);
	// Written when the instructions are saved. This is for a text that has none
	// yet: the last try failed, or the app was closed when it changed.
	if (!own) void filters.write({ agentId, instructions: settings.instructions, launch }, deps);
	const sorted = prefilterAutoDriveReply(turn.reply, settings.instructions, own?.patterns);
	logger.info('Reply sorted', LOG_CONTEXT, {
		agentId,
		...sorted,
		filter: own ? 'own' : 'built-in only',
		sentToModel: sorted.class !== 'finished',
	});
	if (sorted.class === 'finished') {
		return { action: 'stop', reason: 'The reply reports finished work and asks for nothing.' };
	}

	const answer = await answerHelperTask(
		{
			taskId: AUTO_DRIVE_TASK_ID,
			system: getPrompt('auto-drive'),
			prompt: formatAutoDriveInput(settings.instructions, turn),
			maxTokens: AUTO_DRIVE_MAX_TOKENS,
			contextTokens: AUTO_DRIVE_CONTEXT_TOKENS,
			jsonSchema: AUTO_DRIVE_REPLY_SCHEMA,
			timeoutMs: AUTO_DRIVE_TIMEOUT_MS,
			agentId,
			launch,
			launchFeature: 'auto-drive',
			assignment: autoDriveAssignment(settings),
		},
		deps
	);
	switch (answer.status) {
		case 'off':
			return { action: 'off' };
		case 'timed-out':
			return {
				action: 'unavailable',
				reason: `The ${AUTO_DRIVE_LABEL} model took too long to answer.`,
			};
		case 'unavailable':
			logger.warn('Turn not checked: no answer', LOG_CONTEXT, {
				agentId,
				...(answer.code ? { code: answer.code } : {}),
				reason: answer.reason,
			});
			return { action: 'unavailable', reason: answer.reason };
		case 'ok':
			return readReply(answer.json);
	}
}

/** An answer that is not a decision leaves the turn for the user, and says so. */
function readReply(json: unknown): AutoDriveDecision {
	return (
		parseAutoDriveReply(json) ?? {
			action: 'unavailable',
			reason: `The ${AUTO_DRIVE_LABEL} model did not give a decision Maestro could read.`,
		}
	);
}
