/**
 * Auto Drive's decision: read a finished turn against an agent's instructions.
 *
 * The model is the agent's own choice, else the `auto-drive` Local Models task.
 * A local model or an endpoint answers through the task router. A Model Map slot
 * left on a provider answers as one cheap, tool-less turn of that provider, the
 * way tab naming and AI command mode do.
 *
 * A reply that plainly reports finished work never reaches the model
 * (`shared/autoDrivePrefilter.ts`). Everything the filter is unsure of does.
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
import { extractJsonObject } from '../../shared/jsonUtils';
import { answerOnProvider, type ProviderAnswerDependencies } from '../local-models/provider-answer';
import { runLocalTask } from '../local-models/task-router';
import { getPrompt } from '../prompt-manager';
import { logger } from '../utils/logger';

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
	const filter = prefilterAutoDriveReply(request.turn.reply, request.settings.instructions);
	logger.info('Reply sorted', LOG_CONTEXT, { agentId: request.agentId, ...filter });
	if (filter.class === 'finished') {
		return { action: 'stop', reason: 'The reply reports finished work and asks for nothing.' };
	}

	const system = getPrompt('auto-drive');
	const prompt = formatAutoDriveInput(request.settings.instructions, request.turn);
	const assignment = autoDriveAssignment(request.settings);

	const verdict = await runLocalTask(AUTO_DRIVE_TASK_ID, {
		system,
		prompt,
		maxTokens: AUTO_DRIVE_MAX_TOKENS,
		contextTokens: AUTO_DRIVE_CONTEXT_TOKENS,
		jsonSchema: AUTO_DRIVE_REPLY_SCHEMA,
		signal: AbortSignal.timeout(AUTO_DRIVE_TIMEOUT_MS),
		agentId: request.agentId,
		...(assignment ? { assignment } : {}),
	});

	switch (verdict.status) {
		case 'off':
			return { action: 'off' };
		case 'use-provider':
			return decideOnProvider(`${system}\n\n${prompt}`, request, deps);
		case 'cancelled':
			return {
				action: 'unavailable',
				reason: `The ${AUTO_DRIVE_LABEL} model took too long to answer.`,
			};
		case 'unavailable':
			logger.warn('Turn not checked: model unavailable', LOG_CONTEXT, {
				agentId: request.agentId,
				code: verdict.code,
				reason: verdict.reason,
			});
			return { action: 'unavailable', reason: verdict.reason };
		case 'ok':
			return readReply(verdict.json ?? extractJsonObject(verdict.text));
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

/** The slot is a provider: one cheap answer from it, with no tools and nothing written. */
async function decideOnProvider(
	prompt: string,
	request: AutoDriveRequest,
	deps: ProviderAnswerDependencies
): Promise<AutoDriveDecision> {
	const { launch, settings, agentId } = request;
	const answer = await answerOnProvider(
		{
			taskId: AUTO_DRIVE_TASK_ID,
			prompt,
			agentId,
			launch,
			launchFeature: 'auto-drive',
			timeoutMs: AUTO_DRIVE_TIMEOUT_MS,
			assignment: autoDriveAssignment(settings),
		},
		deps
	);
	if (answer.ok) return readReply(extractJsonObject(answer.response));
	logger.warn('Turn not checked: provider gave no answer', LOG_CONTEXT, {
		agentId,
		reason: answer.reason,
	});
	return { action: 'unavailable', reason: answer.reason };
}
