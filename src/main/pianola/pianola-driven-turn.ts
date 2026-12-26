/**
 * Turns that Pianola started, while they run.
 *
 * Reading a turn right is the first line. This one does not depend on it: the agent is
 * told the hard stops with every such turn, it asks before risky commands where its
 * provider can ask, and it is stopped where its provider only shows them. Everything
 * here ends with the turn, and nothing here ever gives an agent more than it had.
 */

import * as path from 'path';
import type { SpawnProcessConfig } from '../ipc/handlers/process/spawn-types';
import type { PermissionDecision, RelaySpawnBinding } from '../permission-relay/types';
import type { ProcessManager } from '../process-manager';
import { resolveHarnessControlMode } from '../../shared/maestro-lib/providers/native-control';
import type { SharePermission } from '../../shared/pianola/turn/action-risk';
import {
	commandHardStop,
	fileHardStop,
	needsPermission,
	protectionOf,
} from '../../shared/pianola/turn/tool-guard';
import { programsIn } from '../../shared/pianola/turn/shell-text';
import { getPrompt } from '../prompt-manager';
import { logger } from '../utils/logger';
import { gitAliases, hookStopOf } from './pianola-git';
import { lookUp } from './pianola-look-up';
import { staysOwn } from './pianola-share';
import { readDecisions } from './pianola-store-main';

const LOG_CONTEXT = '[PianolaDrivenTurn]';

interface DrivenTurn {
	/** The decision whose message started it. */
	decisionId: string;
	cwd: string;
	/** Its files are on this computer, so scripts can be followed. */
	local: boolean;
	share: SharePermission | null;
	/** Set when each tool call is asked for because Pianola started this turn. */
	guard: 'asks' | 'blocks' | null;
}

const LEFT_TO_THE_PERSON =
	'Maestro refused this call. This step is for the person, who is away. Do not try it another way. If only a part of a longer command is risky, run the rest without it. Finish what does not need it, then stop and say in one sentence what is left for them.';

const running = new Map<string, DrivenTurn>();
/** The command a chat's last driven turn was stopped at, until its next turn starts. */
const stopped = new Map<string, string>();
let tellStopped: (processId: string, command: string, decisionId: string) => void = () => undefined;

export const stoppedCommand = (agentId: string, tabId: string): string | undefined =>
	stopped.get(`${agentId}-ai-${tabId}`);

/** The text an agent gets with every turn Pianola starts. */
export const turnLimits = (share: SharePermission | null): string =>
	getPrompt('pianola-turn-limits')
		.replace(
			'{{SHARING}}',
			share
				? `\nPushing this chat's own branch \`${share.branch}\` to \`${share.remote}\` with a plain push and opening its pull request is allowed, unless that deploys something or merges by itself.`
				: '\nPushing and opening pull requests are for the person as well.'
		)
		.trim();

/** Prepare the spawn of a turn. Anything Pianola did not write itself passes unchanged. */
export function prepareDrivenTurn(config: SpawnProcessConfig): SpawnProcessConfig {
	stopped.delete(config.sessionId);
	running.delete(config.sessionId);
	if (!config.pianolaDispatchId) return config;
	const record = readDecisions().find((entry) => entry.id === config.pianolaDispatchId);
	if (record?.drive?.outcome !== 'send' || record.lifecycle?.source.kind === 'human') return config;

	const ssh = config.sessionSshRemoteConfig?.enabled === true;
	const { branch, base } = record.drive;
	const share = branch && base ? { branch, remote: 'origin', base } : null;
	const protection = protectionOf({
		toolType: config.toolType,
		ssh,
		native: resolveHarnessControlMode(config) === 'native',
	});
	// Only ever from full access down to asking. An agent that already asks, or may only
	// read, keeps exactly what the person gave it.
	const guard =
		protection === 'blocks' || (protection === 'asks' && config.permissionMode === 'full')
			? protection
			: null;
	running.set(config.sessionId, {
		decisionId: record.id,
		cwd: config.cwd,
		local: !ssh,
		share,
		guard,
	});
	const limits = turnLimits(share);
	return {
		...config,
		...(guard === 'asks' ? { permissionMode: 'standard' as const, yoloMode: false } : {}),
		...(config.toolType === 'claude-code'
			? { appendSystemPrompt: [config.appendSystemPrompt, limits].filter(Boolean).join('\n\n') }
			: // Other providers read a system prompt only when a chat starts, so it goes with the turn.
				{ prompt: `<turn_limits>\n${limits}\n</turn_limits>\n\n${config.prompt ?? ''}` }),
	};
}

/**
 * Answer a permission request of a turn that would not have asked without Pianola. Null
 * leaves it to the person, as for every other request.
 */
export async function decideDrivenPermission(
	binding: RelaySpawnBinding,
	tool: string,
	input: Record<string, unknown>
): Promise<PermissionDecision | null> {
	const turn = running.get(binding.sessionId);
	if (!turn?.guard || tool === 'AskUserQuestion') return null;
	const at = folderOf(turn, input);
	const why =
		at === null
			? 'a command in another folder'
			: (needsPermission(tool, input, {
					...turn,
					aliases: turn.local ? await gitAliases(path.join(turn.cwd, at)) : {},
				}) ?? (await scriptHardStop(turn, input, true)));
	logger.info(why ? 'Left to the person' : 'Allowed', LOG_CONTEXT, { tool });
	if (!why) return { behavior: 'allow', updatedInput: input };
	// Oh My Pi waits half a minute, which is too short for a person. The agent says what is
	// left, and that is a question like any other.
	return turn.guard === 'blocks' ? { behavior: 'deny', message: LEFT_TO_THE_PERSON } : null;
}

/** Where a call runs, seen from the agent's folder. Null when that is outside of it. */
function folderOf(turn: DrivenTurn, input: Record<string, unknown>): string | null {
	const cwd = input.cwd ?? input.workdir;
	if (typeof cwd !== 'string' || !cwd) return '.';
	const at = path.relative(turn.cwd, path.resolve(turn.cwd, cwd)).replace(/\\/g, '/');
	return at.startsWith('..') || path.isAbsolute(at) ? null : at || '.';
}

/** What the scripts and hooks behind a call do, when they can be found. */
async function scriptHardStop(
	turn: DrivenTurn,
	input: Record<string, unknown>,
	strict: boolean
): Promise<string | null> {
	const command = input.command ?? input.cmd ?? input.script;
	const code = input.code;
	const commands =
		typeof command === 'string' ? [command] : typeof code === 'string' ? programsIn(code) : [];
	const at = folderOf(turn, input);
	const commits = typeof code === 'string' && /\bcommit\s*\(/.test(code);
	if ((commands.length === 0 && !commits) || !turn.local || at === null) return null;
	const text = [...(at === '.' ? [] : [`cd ${at}`]), ...commands].join(' && ');
	// Code can commit through a helper of its own. The hooks run all the same.
	const hook = await hookStopOf(commits ? `${text}\ngit commit` : text, turn.cwd);
	if (hook) return hook;
	if (
		turn.share &&
		/\bgit\b[^\n;&|]*\spush\b/.test(text) &&
		!(await staysOwn(turn.cwd, turn.share))
	)
		return 'git push, which reaches further here than its own branch';
	const { shown, unclear } = await lookUp(turn.cwd, `\`\`\`\n${text}\n\`\`\``, true);
	for (const { file, content, imported } of shown) {
		const stop = fileHardStop(file, content, turn.share, imported);
		if (stop) return `${stop} (${file})`;
	}
	return strict && unclear.length > 0 ? `${unclear[0].command}. ${unclear[0].why}` : null;
}

/** Watch what driven turns run, and stop one at a hard stop. */
export function watchDrivenTurns(
	processes: Pick<ProcessManager, 'on' | 'kill'>,
	tell: typeof tellStopped
): void {
	tellStopped = tell;
	const stop = (processId: string, command: string, why: string): void => {
		const turn = running.get(processId);
		if (!turn) return;
		running.delete(processId);
		stopped.set(processId, command);
		processes.kill(processId);
		logger.warn('Driven turn stopped', LOG_CONTEXT, { processId, why });
		tellStopped(processId, command, turn.decisionId);
	};
	processes.on('tool-execution', (processId: string, { state }: { state?: unknown }) => {
		const turn = running.get(processId);
		if (!turn || !state || typeof state !== 'object') return;
		const { status, input } = state as { status?: string; input?: unknown };
		if (!input || typeof input !== 'object' || status === 'completed' || status === 'failed')
			return;
		const call = input as Record<string, unknown>;
		const command = call.command ?? call.cmd ?? call.script;
		if (typeof command !== 'string') return;
		// A turn that asks or is refused never gets as far as this.
		const now = commandHardStop(command, turn.share);
		if (now && !turn.guard) return stop(processId, command, now);
		if (!turn.guard)
			void scriptHardStop(turn, call, false).then(
				(why) => why && stop(processId, command, why),
				() => undefined
			);
	});
	processes.on('exit', (processId: string) => running.delete(processId));
}

/** Whether this spawn has to ask before every tool call, see `prepareToolGuardArgs`. */
export const refusesRiskyCalls = (processId: string): boolean =>
	running.get(processId)?.guard === 'blocks';
