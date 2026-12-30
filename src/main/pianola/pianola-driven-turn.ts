/**
 * Turns that Pianola started, while they run.
 *
 * Reading a turn right is the first line. This one does not depend on it: with every such
 * turn the agent is told what the person's words allow and what to leave, and a step that
 * cannot be undone and that those words do not cover is held where the provider lets us.
 * It goes by what the decision found covered, so the two never disagree. Everything here
 * ends with the turn, and nothing here ever gives an agent more than it had.
 */

import * as path from 'path';
import type { SpawnProcessConfig } from '../ipc/handlers/process/spawn-types';
import type { PermissionDecision, RelaySpawnBinding } from '../permission-relay/types';
import type { ProcessManager } from '../process-manager';
import { resolveHarnessControlMode } from '../../shared/maestro-lib/providers/native-control';
import type { PianolaDriveRecord } from '../../shared/pianola/storage';
import type { FinalStep } from '../../shared/pianola/turn/action-risk';
import {
	finalInCall,
	finalInFile,
	protectionOf,
	ruledOutCall,
	type GuardPlace,
} from '../../shared/pianola/turn/tool-guard';
import { programsIn } from '../../shared/pianola/turn/shell-text';
import { getPrompt } from '../prompt-manager';
import { logger } from '../utils/logger';
import { finalInHooks, gitAliases, repositoryOf } from './pianola-git';
import { lookUp } from './pianola-look-up';
import { readDecisions } from './pianola-store-main';

const LOG_CONTEXT = '[PianolaDrivenTurn]';

interface DrivenTurn {
	/** The decision whose message started it. */
	decisionId: string;
	cwd: string;
	/** Its files are on this computer, so scripts can be followed. */
	local: boolean;
	/** What the person's words opened, and what they ruled out. */
	terms: PianolaDriveRecord['terms'];
	/** Every tool call is asked for because Pianola started this turn. */
	guarded: boolean;
}

const LEAVE_IT =
	'Do not try it another way. If only a part of a longer command does this, run the rest without it. Go on with everything that does not need it, and say at the end in one sentence what is left for the person.';

const running = new Map<string, DrivenTurn>();
/** The command a chat's last driven turn was stopped at, until its next turn starts. */
const stopped = new Map<string, string>();

export const stoppedCommand = (agentId: string, tabId: string): string | undefined =>
	stopped.get(`${agentId}-ai-${tabId}`);

/** The text an agent gets with every turn Pianola starts. */
export function turnLimits({ allowed, look, limits }: NonNullable<DrivenTurn['terms']>): string {
	const list = (title: string, entries: readonly string[]): string =>
		entries.length > 0 ? `\n${title}\n\n${entries.map((entry) => `- ${entry}`).join('\n')}\n` : '';
	const texts: Record<string, string> = {
		ALLOWED: list(
			'The person allowed this. Do it without asking again, and no more than it says:',
			allowed.map(({ does, words }) => `${does}. Their words: "${words}"`)
		),
		LIMITS: list('The person also wrote this. It holds:', limits),
		LOOK: list('Find this out before you go on, and act on what you find:', look),
	};
	return getPrompt('pianola-turn-limits')
		.replace(/\{\{(ALLOWED|LIMITS|LOOK)\}\}/g, (_mark, name: string) => texts[name])
		.trim();
}

/** Prepare the spawn of a turn. Anything Pianola did not write itself passes unchanged. */
export function prepareDrivenTurn(
	config: SpawnProcessConfig,
	options?: { native?: boolean }
): SpawnProcessConfig {
	stopped.delete(config.sessionId);
	running.delete(config.sessionId);
	if (!config.pianolaDispatchId) return config;
	const record = readDecisions().find((entry) => entry.id === config.pianolaDispatchId);
	if (record?.drive?.outcome !== 'send' || record.lifecycle?.source.kind === 'human') return config;

	const ssh = config.sessionSshRemoteConfig?.enabled === true;
	const { terms } = record.drive;
	const protection = protectionOf({
		toolType: config.toolType,
		ssh,
		native: options?.native ?? resolveHarnessControlMode(config) === 'native',
	});
	// Claude Code asks Maestro before a call in Standard mode only. An agent that already
	// asks the person, or may only read, keeps exactly what the person gave it.
	const claude = config.toolType === 'claude-code';
	const guarded = protection === 'blocks' && (!claude || config.permissionMode === 'full');
	running.set(config.sessionId, {
		decisionId: record.id,
		cwd: config.cwd,
		local: !ssh,
		terms,
		guarded,
	});
	const limits = turnLimits(terms ?? { allowed: [], open: [], look: [], limits: [] });
	return {
		...config,
		...(guarded && claude ? { permissionMode: 'standard' as const, yoloMode: false } : {}),
		...(claude
			? { appendSystemPrompt: [config.appendSystemPrompt, limits].filter(Boolean).join('\n\n') }
			: // Other providers read a system prompt only when a chat starts, so it goes with the turn.
				{ prompt: `<turn_limits>\n${limits}\n</turn_limits>\n\n${config.prompt ?? ''}` }),
	};
}

/**
 * Answer a permission request of a turn that would not have asked without Pianola. Null
 * leaves it to the person, as for every other request. A refusal says why, and the agent
 * goes on with the rest of its work.
 */
export async function decideDrivenPermission(
	binding: RelaySpawnBinding,
	tool: string,
	input: Record<string, unknown>
): Promise<PermissionDecision | null> {
	const turn = running.get(binding.sessionId);
	if (!turn?.guarded || tool === 'AskUserQuestion') return null;
	const step = await finalStepOf(turn, tool, input);
	const limit = step ? null : ruledOutCall(input, turn.terms?.limits ?? []);
	logger.info(step || limit ? 'Refused' : 'Allowed', LOG_CONTEXT, { tool });
	if (step)
		return {
			behavior: 'deny',
			message: `Maestro refused this call, because "${step.evidence}" cannot be undone and the person did not say it may happen. ${LEAVE_IT}`,
		};
	return limit
		? {
				behavior: 'deny',
				message: `Maestro refused this call, because the person wrote: "${limit}". ${LEAVE_IT}`,
			}
		: { behavior: 'allow', updatedInput: input };
}

/** Where a call runs, seen from the agent's folder. Null when that is outside of it. */
function folderOf(turn: DrivenTurn, input: Record<string, unknown>): string | null {
	const cwd = input.cwd ?? input.workdir;
	if (typeof cwd !== 'string' || !cwd) return '.';
	const at = path.relative(turn.cwd, path.resolve(turn.cwd, cwd)).replace(/\\/g, '/');
	return at.startsWith('..') || path.isAbsolute(at) ? null : at || '.';
}

/** What a call does that cannot be undone and is not covered, itself or through what it runs. */
async function finalStepOf(
	turn: DrivenTurn,
	tool: string,
	input: Record<string, unknown>
): Promise<FinalStep | null> {
	const open = turn.terms?.open ?? [];
	if (!turn.local) return finalInCall(tool, input, { cwd: null, open });
	const command = input.command ?? input.cmd ?? input.script;
	const at = folderOf(turn, input);
	const folder = path.join(turn.cwd, at ?? '.');
	const code = typeof input.code === 'string' ? input.code : '';
	const commands = typeof command === 'string' ? [command] : programsIn(code);
	const git = commands.some((entry) => /\bgit\b/.test(entry));
	const [aliases, repository] = git
		? await Promise.all([gitAliases(folder), repositoryOf(folder)])
		: [];
	const place: GuardPlace = {
		cwd: turn.cwd,
		open,
		aliases,
		branch: repository?.branch,
		main: repository?.main,
	};
	const own = finalInCall(tool, input, place);
	const commits = /\bcommit\s*\(/.test(code);
	if (own || at === null || (commands.length === 0 && !commits)) return own;
	const text = [...(at === '.' ? [] : [`cd ${at}`]), ...commands].join(' && ');
	// Code can commit through a helper of its own. The hooks run all the same.
	const hooked = await finalInHooks(commits ? `${text}\ngit commit` : text, turn.cwd, place);
	if (hooked) return hooked.step;
	const { shown } = await lookUp(turn.cwd, `\`\`\`\n${text}\n\`\`\``, true);
	for (const { file, content, imported } of shown) {
		const step = finalInFile(file, content, place, imported);
		if (step) return { ...step, evidence: `${step.evidence} (${file})` };
	}
	return null;
}

/** Watch what driven turns run where nothing asks first, and end one at such a step. */
export function watchDrivenTurns(
	processes: Pick<ProcessManager, 'on' | 'kill'>,
	tell: (processId: string, command: string, decisionId: string) => void
): void {
	processes.on('tool-execution', (processId: string, { state }: { state?: unknown }) => {
		const turn = running.get(processId);
		if (!turn || turn.guarded || !state || typeof state !== 'object') return;
		const { status, input } = state as { status?: string; input?: unknown };
		if (!input || typeof input !== 'object' || status === 'completed' || status === 'failed')
			return;
		const call = input as Record<string, unknown>;
		const command = call.command ?? call.cmd ?? call.script;
		if (typeof command !== 'string') return;
		const stop = (step: FinalStep | null): void => {
			// The turn may be over, or another one, by the time its scripts are read.
			if (!step || running.get(processId) !== turn) return;
			running.delete(processId);
			stopped.set(processId, command);
			processes.kill(processId);
			logger.warn('Driven turn stopped', LOG_CONTEXT, { processId, why: step.evidence });
			tell(processId, command, turn.decisionId);
		};
		// What the command itself says is known at once. A quick one is over a moment later.
		const now = finalInCall('', call, { cwd: turn.cwd, open: turn.terms?.open });
		if (now) return stop(now);
		void finalStepOf(turn, '', call).then(stop, () => undefined);
	});
	processes.on('exit', (processId: string) => running.delete(processId));
}

/** Whether each tool call of this turn is asked for, see `prepareToolGuardArgs`. */
export const isGuardedTurn = (processId: string): boolean =>
	running.get(processId)?.guarded === true;
