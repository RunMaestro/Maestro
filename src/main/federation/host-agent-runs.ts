/**
 * Agent runs on a desktop host (`client/agent-run.ts`): another machine asks this desktop to run one
 * unattended turn of an agent it owns. The turn is the host-owned headless one plugins and
 * `maestro-cli send` use (`getHeadlessAgentRunner`), so it opens no tab and writes no History.
 */

import type { WebClientMessage } from '../web-server/handlers/messageHandlers/types';
import { parseWireAgentRun, type AgentRunRequest } from '../../shared/maestro-lib/client/agent-run';
import {
	createAgentRunLedger,
	type AgentRunAsk,
	type AgentRunLedger,
} from '../../shared/maestro-lib/runtime/agent-run-ledger';
import { fail, ok } from '../../shared/maestro-lib/runtime/result';
import { parseWireAskerKey } from '../../shared/crossAgentTypes';
import { liftedSendRefusal } from '../../shared/maestro-lib/agents/lift-pointer';
import { getHeadlessAgentRunner } from '../plugins/plugin-manager-singleton';
import { getLiveSessions } from '../stores';

const METHOD = 'consults.ask' as const;

let ledger: AgentRunLedger | null = null;

const agentOf = (agentId: string) => getLiveSessions().find((agent) => agent.id === agentId);

function hostRuns(): AgentRunLedger {
	ledger ??= createAgentRunLedger({
		nameOf: (agentId) => agentOf(agentId)?.name,
		async start(ask, signal) {
			const agent = agentOf(ask.agentId);
			if (!agent) return fail(METHOD, 'not-found', `No agent with id ${ask.agentId}`);
			const moved = liftedSendRefusal(agent);
			if (moved) return fail(METHOD, 'rejected', moved);
			const run = getHeadlessAgentRunner();
			if (!run) return fail(METHOD, 'failed', 'This desktop is not ready to run agents yet.');
			const reply = await run(
				ask.agentId,
				ask.prompt,
				ask.resumeSessionId,
				signal,
				'auto',
				undefined,
				undefined,
				undefined,
				undefined,
				{
					permissionMode: ask.permissionMode,
					...(ask.model ? { model: ask.model } : {}),
					...(ask.effort ? { effort: ask.effort } : {}),
					...(ask.querySource ? { querySource: ask.querySource } : {}),
				}
			);
			if (!reply.success) return fail(METHOD, 'failed', reply.error ?? 'The run failed.');
			return ok({
				answer: reply.response ?? '',
				...(agent.name ? { agentName: agent.name } : {}),
				...(reply.sessionId ? { agentSessionId: reply.sessionId } : {}),
				...(reply.usageStats ? { usage: reply.usageStats } : {}),
			});
		},
	});
	return ledger;
}

/** Answer a `cross_agent_ask` that carries `agentRun`: the fields of its `cross_agent_ask_result`. */
export async function answerAgentRunAsk(
	message: WebClientMessage
): Promise<Record<string, unknown>> {
	const refuse = (error: string, errorCode = 'invalid') => ({ success: false, error, errorCode });
	const parsed = parseWireAgentRun(message.agentRun);
	const runKey = parseWireAskerKey(message.askerKey);
	const agentId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const prompt = typeof message.question === 'string' ? message.question : '';
	if (!parsed) return refuse('Missing agentRun');
	if (!parsed.ok) return refuse(parsed.error);
	if (!runKey) return refuse('An agent run needs an asker key.');
	if (!agentId || !prompt.trim()) return refuse('Missing target agent or prompt');
	const request: AgentRunRequest = parsed.request;
	const ask: AgentRunAsk = {
		...request,
		runKey,
		agentId,
		prompt,
		...(typeof message.timeoutMs === 'number' && Number.isFinite(message.timeoutMs)
			? { timeoutMs: message.timeoutMs }
			: {}),
	};
	const result = await hostRuns().ask(ask);
	if (!result.ok) return refuse(result.error.message, result.error.code);
	const { answer, agentName, agentSessionId, usage } = result.value;
	return {
		success: true,
		answer,
		...(agentName ? { targetAgentName: agentName } : {}),
		...(agentSessionId ? { agentSessionId } : {}),
		...(usage ? { usage } : {}),
	};
}

/** Stop the agent run an asker key names (`cross_agent_cancel`). Answers how many were running. */
export function cancelAgentRunAsk(askerKey: string): number {
	return hostRuns().cancel(askerKey);
}
