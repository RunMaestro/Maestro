/**
 * A hosted participant's group chat turn, run on the agent's host (`hostedTurnRunner()`).
 *
 * There is no process here, so this module reports to the engine what the process listeners report
 * for a local turn: the provider session (the participant resumes it next round), the usage, and
 * the end. The host sends no output while the turn runs, so there is no live peek, and the engine's
 * silence budget is fed while the host still owes the answer; its ceiling on one turn still holds.
 */

import {
	PARTICIPANT_MAX_DURATION_MS,
	type GroupChatEngine,
} from '../../shared/maestro-lib/groupchat/router';
import { groupChatTurnAgent } from '../../shared/maestro-lib/groupchat/spawn';
import type { GroupChatLauncher, GroupChatSpawn } from '../../shared/maestro-lib/groupchat/types';
import { hostedTurnRunner } from '../utils/hosted-launch-guard';
import { captureException } from '../utils/sentry';
import { beginGroupChatTurn } from './group-chat-turn-metrics';

const ACTIVITY_INTERVAL_MS = 60_000;

/** The turns running on a host now, by their group chat process id. */
const running = new Map<string, AbortController>();

type TurnReports = Pick<
	GroupChatEngine,
	'noteActivity' | 'sessionAnnounced' | 'usageReported' | 'turnEnded'
>;

/**
 * Start a participant's turn on its host. Undefined when its agent runs from this machine. The
 * answer is reported to the engine once the caller has registered the turn, never before.
 */
export function startHostedParticipantTurn(
	spawn: GroupChatSpawn,
	engine: () => TurnReports,
	launcher: () => GroupChatLauncher
): { success: true } | undefined {
	const { processId, ownerAgentId, prompt } = spawn;
	if (spawn.launchFeature !== 'group-chat-participant' || !ownerAgentId || !prompt) {
		return undefined;
	}
	const run = hostedTurnRunner(ownerAgentId);
	if (!run) return undefined;

	const controller = new AbortController();
	running.set(processId, controller);
	// This turn never reaches the spawn choke point, so its clock and ledger start here.
	beginGroupChatTurn(processId, groupChatTurnAgent(spawn));
	const alive = setInterval(() => engine().noteActivity(processId), ACTIVITY_INTERVAL_MS);

	const follow = async (): Promise<void> => {
		// A Grok session resumes only with the binding its host holds; the prompt carries the chat.
		const resume = spawn.providerId === 'grok' ? undefined : spawn.resumeProviderSessionId;
		const outcome = await run({
			prompt,
			permissionMode: spawn.readOnlyMode ? 'readonly' : 'full',
			querySource: 'auto',
			...(resume ? { resumeSessionId: resume } : {}),
			timeoutMs: PARTICIPANT_MAX_DURATION_MS,
			signal: controller.signal,
		}).finally(() => {
			clearInterval(alive);
			running.delete(processId);
		});
		// The caller registers the turn when `start` resolves, so a run that failed at once must not
		// end before that.
		await new Promise((resolve) => setTimeout(resolve, 0));
		if (outcome.status === 'completed') {
			if (outcome.agentSessionId) {
				await engine().sessionAnnounced(processId, outcome.agentSessionId);
			}
			if (outcome.usage) engine().usageReported(processId, outcome.usage);
		}
		const failure = 'error' in outcome ? outcome.error : '';
		await engine().turnEnded(
			{
				processId,
				text:
					outcome.status === 'completed'
						? outcome.answer
						: failure && `[This turn did not finish: ${failure}]`,
				// Only a failure is read for a lost provider session, not an answer that mentions one.
				rawOutput: failure,
				exitCode: outcome.status === 'completed' ? 0 : null,
			},
			launcher()
		);
	};
	follow().catch((error) => {
		void captureException(error, { operation: 'groupChat:hostedTurn', processId });
	});
	return { success: true };
}

/** Stop a turn running on a host. False when `processId` names none (it is a process here). */
export function stopHostedParticipantTurn(processId: string): boolean {
	const controller = running.get(processId);
	controller?.abort();
	return controller !== undefined;
}
