/**
 * Agent runs on a headless host (`client/agent-run.ts`): one unattended turn of an agent here,
 * answered to the machine that asked and written nowhere else.
 *
 * The turn is the one an Auto Run task gets (`createAutoRunTurnRunner`): this host's system prompt,
 * environment, token source, and watchdog, with the permission the asker named. Its process is
 * registered beside the agent's tabs, so shutdown and fencing stop it and no tab reads busy for it.
 *
 * A run that asks for a `shell` is a command of this host instead (`shell-process.ts`).
 */

import { liftedSendRefusal } from '../agents/lift-pointer';
import type { ConsultAnswer } from '../client/types';
import type { StatsRecordResult } from '../turns/stats';
import { createAgentRunLedger, type AgentRunLedger } from './agent-run-ledger';
import { createAutoRunTurnRunner } from './autorun-turns';
import { goalVerifyAnswer, goalVerifyRequest, type GoalVerifyAgent } from './goal-verify';
import { fail, ok } from './result';
import { runShellAsk } from './shell-process';
import type { RuntimeSideQuestionsOptions } from './side-questions';

/** The registry slot of one run: beside the tabs, one per run. */
export function agentRunSlot(runKey: string): string {
	return `agent-run:${runKey}`;
}

/** The runner writes no stats in this mode, so this is never handed out. */
const NO_USAGE_ROW: StatsRecordResult = {
	ok: false,
	reason: 'disabled',
	message: 'The machine that asked for an agent run records its usage.',
};

export type RuntimeAgentRunsOptions = Pick<
	RuntimeSideQuestionsOptions,
	'paths' | 'repository' | 'registry' | 'host' | 'deps'
>;

export function createRuntimeAgentRuns(options: RuntimeAgentRunsOptions): AgentRunLedger {
	const { repository } = options;
	const nameOf = (agentId: string): string | undefined => repository.getAgent(agentId)?.name;
	return createAgentRunLedger({
		nameOf,
		async start(ask, signal) {
			const method = 'consults.ask' as const;
			const record = repository.getAgent(ask.agentId);
			if (!record) return fail(method, 'not-found', `No agent with id ${ask.agentId}`);
			const moved = liftedSendRefusal(record);
			if (moved) return fail(method, 'rejected', moved);
			if (ask.shell) {
				const { prompt: command, shell, querySource } = ask;
				if (shell.goalVerify) {
					const verify = options.host.runGoalVerify;
					if (!verify) return fail(method, 'unsupported', 'This host cannot run a verify command.');
					const request = goalVerifyRequest(options.paths, record as GoalVerifyAgent, command);
					const removed = new AbortController();
					const stop = () => removed.abort();
					const done = verify(request, AbortSignal.any([signal, removed.signal]));
					// Removing the agent ends the check, as it ends the agent's other commands.
					options.registry.registerShell(record.id, {
						done,
						interrupt: stop,
						terminate: stop,
						terminateNow: stop,
					});
					return goalVerifyAnswer(await done, record.name);
				}
				return runShellAsk({ command, shell, querySource }, record, signal, (running) =>
					options.registry.registerShell(record.id, running.turn)
				);
			}
			const runner = createAutoRunTurnRunner({
				agentId: record.id,
				paths: options.paths,
				repository,
				registry: options.registry,
				statsRecorder: {
					recordQuery: async () => NO_USAGE_ROW,
					recordRefusal: async () => NO_USAGE_ROW,
					settleRefusal: async () => NO_USAGE_ROW,
				},
				host: options.host,
				deps: options.deps,
				onStream: () => undefined,
				processTabId: agentRunSlot(ask.runKey),
				agentRun: {
					permissionMode: ask.permissionMode,
					...(ask.querySource ? { querySource: ask.querySource } : {}),
					...(ask.images ? { images: ask.images } : {}),
				},
			});
			const result = await runner.run({
				purpose: 'task',
				prompt: ask.prompt,
				...(ask.resumeSessionId ? { resumeSessionId: ask.resumeSessionId } : {}),
				model: ask.model ?? record.customModel,
				effort: ask.effort ?? record.customEffort,
				signal,
			});
			if (!result.success) return fail(method, 'failed', result.error ?? 'The run failed.');
			const answer: ConsultAnswer = {
				answer: result.response ?? '',
				...(record.name ? { agentName: record.name } : {}),
				...(result.agentSessionId ? { agentSessionId: result.agentSessionId } : {}),
				...(result.usageStats ? { usage: result.usageStats } : {}),
			};
			return ok(answer);
		},
	});
}
