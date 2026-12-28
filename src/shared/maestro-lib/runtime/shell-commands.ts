/**
 * Command mode (`!`) of a chat on a headless host: the host half of a hosted agent's `!command`,
 * and of `maestro-cli dispatch --shell` / `shell` against such a host.
 *
 * As on a desktop (`services/shellCommand.ts` in the renderer), a run is one card in the tab's
 * transcript and the agent never sees it. The card is stored when the command starts and again when
 * it ends, so every client draws it; the output in between is kept here and read with `rawFrom`.
 */

import type {
	ChatShellCommandRequest,
	ChatShellRun,
	ChatShellRunStatus,
} from '../../chatShellCommands';
import {
	closedShellCard,
	DEFAULT_CHAT_SHELL_TAIL_LINES,
	isRunningShellCard,
	SHELL_COMMAND_OUTPUT_LIMIT,
} from '../../chatShellCommands';
import { expandTilde } from '../../pathUtils';
import { processCarriageReturns, stripAnsiCodes, tailLines } from '../../stringUtils';
import { asRecord } from '../../typeGuards';
import { generateUUID } from '../../uuid';
import type { AgentRepository } from '../agents/repository';
import { readLiftedTo } from '../agents/lift-pointer';
import type { ClientResult } from '../client/types';
import { logger } from '../host';
import { unusableCwdReason } from '../launch/cwd';
import type { MaestroPaths } from '../paths/resolve';
import { readSettingsStore } from '../store/read-stores';
import type { LogEntryRecord } from '../store/transcript';
import type { EventBus } from '../client/event-bus';
import type { ProcessRegistry } from './processes';
import { fail, ok } from './result';
import { shellRunRefusal, startShellProcess, type ShellProcess } from './shell-process';

const LOG_CONTEXT = 'ShellCommands';
const METHOD = 'tabs.shellCommand' as const;
/** What a killed command exits with (SIGKILL), as the desktop's card says. */
const KILLED_EXIT_CODE = 137;

/** The transcript card of a run, as the renderer's `LogEntry.shellCommand` holds it. */
interface ShellCard {
	command: string;
	request?: string;
	cwd: string;
	status: 'running' | 'finished' | 'cancelled';
	exitCode?: number;
	durationMs?: number;
	truncated?: boolean;
}

type ShellEntry = LogEntryRecord & { shellCommand: ShellCard };

interface LiveRun {
	agentId: string;
	tabId: string;
	entry: ShellEntry;
	/** Absent until the card is stored. */
	process?: ShellProcess;
	cancelled: boolean;
}

export type RuntimeShellCommand = (
	agentId: string,
	request: Omit<ChatShellCommandRequest, 'sessionId'>
) => Promise<ClientResult<ChatShellRun>>;

export interface RuntimeShellCommandsOptions {
	paths: Pick<MaestroPaths, 'settingsFile'>;
	repository: Pick<
		AgentRepository,
		'getAgent' | 'getTab' | 'appendTranscript' | 'replaceTranscriptEntry'
	>;
	registry: Pick<ProcessRegistry, 'registerShell'>;
	bus: Pick<EventBus, 'subscribe'>;
	/** The tab's transcript changed outside a turn: clients read it again. */
	transcriptChanged(agentId: string, tabId: string): void;
	/** Seam for tests. */
	start?: typeof startShellProcess;
}

function isShellEntry(entry: unknown): entry is ShellEntry {
	const card = asRecord(asRecord(entry)?.shellCommand);
	return typeof card?.command === 'string';
}

function describe(tabId: string, entry: ShellEntry, status: ChatShellRunStatus): ChatShellRun {
	const { command, cwd, exitCode, durationMs, truncated } = entry.shellCommand;
	return {
		runId: entry.id,
		tabId,
		command,
		cwd,
		status,
		...(exitCode !== undefined ? { exitCode } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(truncated ? { truncated } : {}),
	};
}

type CardStore = Pick<RuntimeShellCommandsOptions, 'repository' | 'transcriptChanged'>;

async function storeCard(
	{ repository, transcriptChanged }: CardStore,
	{ agentId, tabId, entry }: Pick<LiveRun, 'agentId' | 'tabId' | 'entry'>
): Promise<void> {
	// Gone with its tab, or by a delete: a write would bring it back at the end of the transcript.
	const logs = repository.getTab(agentId, tabId)?.logs;
	if (!Array.isArray(logs) || !logs.some((held) => asRecord(held)?.id === entry.id)) return;
	const written = await repository.replaceTranscriptEntry(agentId, tabId, structuredClone(entry));
	if (written.ok) transcriptChanged(agentId, tabId);
	else {
		logger.warn(`A command's card was not stored: ${written.error.message}`, LOG_CONTEXT, {
			agentId,
			tabId,
		});
	}
}

/**
 * Close the cards that still say running when a host starts: the host before it stopped mid-command,
 * and its commands and their output went with it. An agent that moved to another host keeps its
 * cards, which are that host's.
 */
export async function closeInterruptedShellCards(
	options: CardStore & { repository: Pick<AgentRepository, 'listAgents' | 'isTabParked'> }
): Promise<void> {
	for (const agent of options.repository.listAgents()) {
		if (readLiftedTo(agent.liftedTo)) continue;
		for (const { id: tabId } of agent.aiTabs ?? []) {
			// A tab with a running card is never parked, so there is no file to read here.
			if (options.repository.isTabParked(agent.id, tabId)) continue;
			const logs = options.repository.getTab(agent.id, tabId)?.logs;
			for (const entry of Array.isArray(logs) ? logs : []) {
				if (!isShellEntry(entry) || !isRunningShellCard(entry)) continue;
				await storeCard(options, { agentId: agent.id, tabId, entry: closedShellCard(entry) });
			}
		}
	}
}

export function createRuntimeShellCommands(
	options: RuntimeShellCommandsOptions
): RuntimeShellCommand {
	const { repository } = options;
	const start = options.start ?? startShellProcess;
	const live = new Map<string, LiveRun>();

	/** The host's own shell variables (Settings -> Environment). */
	const hostEnv = (): Record<string, string> => {
		const settings = readSettingsStore(options.paths.settingsFile);
		const vars = asRecord(settings.status === 'ok' ? settings.data.shellEnvVars : undefined) ?? {};
		return Object.fromEntries(
			Object.entries(vars).filter(
				(entry): entry is [string, string] => typeof entry[1] === 'string'
			)
		);
	};

	// A tab or an agent that goes takes its commands with it: nobody is left to see or stop them.
	options.bus.subscribe(
		(event) => {
			if (event.type !== 'tab.removed' && event.type !== 'agent.removed') return;
			for (const run of live.values()) {
				if (run.agentId !== event.agentId) continue;
				if (event.type === 'tab.removed' && run.tabId !== event.tabId) continue;
				kill(run);
			}
		},
		{ types: ['tab.removed', 'agent.removed'] }
	);

	function kill(run: LiveRun): void {
		run.cancelled = true;
		run.process?.kill();
	}

	async function settle(run: LiveRun, exitCode: number, note = ''): Promise<void> {
		const { entry } = run;
		entry.text += note;
		entry.shellCommand = {
			...entry.shellCommand,
			status: run.cancelled ? 'cancelled' : 'finished',
			exitCode,
			durationMs: Date.now() - entry.timestamp,
		};
		// Read as finished from here on; the stored card answers once it is written.
		await storeCard(options, run);
		live.delete(entry.id);
	}

	function append(run: LiveRun, text: string): void {
		const room = SHELL_COMMAND_OUTPUT_LIMIT - run.entry.text.length;
		if (text.length > room) run.entry.shellCommand.truncated = true;
		run.entry.text += text.slice(0, Math.max(0, room));
	}

	async function run(
		agentId: string,
		tabId: string,
		request: Omit<ChatShellCommandRequest, 'sessionId'>
	): Promise<ClientResult<ChatShellRun>> {
		const agent = repository.getAgent(agentId);
		const command = request.command?.trim();
		if (!agent) return fail(METHOD, 'not-found', `No agent ${agentId}.`);
		if (!command) return fail(METHOD, 'invalid', 'shell run requires a command');
		const refused = shellRunRefusal(agent);
		if (refused) return fail(METHOD, 'rejected', refused);
		const cwd = expandTilde(agent.cwd ?? '');
		if (!cwd) return fail(METHOD, 'rejected', 'The agent has no working directory to run in.');

		const started: LiveRun = {
			agentId,
			tabId,
			cancelled: false,
			entry: {
				id: request.runId ?? generateUUID(),
				timestamp: Date.now(),
				source: 'stdout',
				text: '',
				...(request.originHost ? { sentFrom: request.originHost } : {}),
				shellCommand: {
					command,
					...(request.request ? { request: request.request } : {}),
					cwd,
					status: 'running',
				},
			},
		};
		const { entry } = started;
		// Known before the first wait, so the same run asked for again joins this one.
		live.set(entry.id, started);
		const stored = await repository.appendTranscript(agentId, tabId, [structuredClone(entry)]);
		if (!stored.ok) {
			live.delete(entry.id);
			return stored;
		}
		options.transcriptChanged(agentId, tabId);

		const unusable = unusableCwdReason(cwd);
		if (unusable || started.cancelled) {
			await settle(
				started,
				started.cancelled ? KILLED_EXIT_CODE : 1,
				unusable ? `Failed to run command: ${unusable}` : ''
			);
			return ok(describe(tabId, entry, entry.shellCommand.status));
		}
		const running = start({
			command,
			cwd,
			shell: 'login',
			hostEnv: hostEnv(),
			env: request.env,
			onOutput: (text) => append(started, text),
		});
		started.process = running;
		// Quit waits for the card to be stored, not only for the process to end.
		const done = running.done.then(({ exitCode, error }) =>
			settle(
				started,
				error ? 1 : (exitCode ?? KILLED_EXIT_CODE),
				error ? `Failed to run command: ${error}` : ''
			)
		);
		const stopped =
			(stop: () => void): (() => void) =>
			() => {
				started.cancelled = true;
				stop();
			};
		options.registry.registerShell(agentId, {
			done,
			interrupt: stopped(running.turn.interrupt),
			terminate: stopped(running.turn.terminate),
			terminateNow: stopped(running.turn.terminateNow),
		});
		return ok(describe(tabId, entry, 'running'));
	}

	/** The run a request names: an id in any tab of the agent (or the named one), else the newest. */
	function find(
		agentId: string,
		tabIds: string[],
		runId: string | undefined
	): { tabId: string; entry: ShellEntry; run?: LiveRun } | undefined {
		const run = runId === undefined ? undefined : live.get(runId);
		if (run) {
			return run.agentId === agentId && tabIds.includes(run.tabId)
				? { tabId: run.tabId, entry: run.entry, run }
				: undefined;
		}
		for (const tabId of tabIds) {
			const logs = repository.getTab(agentId, tabId)?.logs;
			const cards = (Array.isArray(logs) ? logs : []).filter(isShellEntry);
			const entry = runId === undefined ? cards.at(-1) : cards.find((card) => card.id === runId);
			if (!entry) continue;
			const current = live.get(entry.id);
			return { tabId, entry: current?.entry ?? entry, ...(current ? { run: current } : {}) };
		}
		return undefined;
	}

	return async (agentId, request) => {
		const agent = repository.getAgent(agentId);
		if (!agent) return fail(METHOD, 'not-found', `No agent ${agentId}.`);
		const allTabs = (agent.aiTabs ?? []).map((tab) => tab.id);
		const tabId = request.tabId ?? agent.activeTabId ?? allTabs[0];
		if (typeof tabId !== 'string' || !repository.getTab(agentId, tabId)) {
			return fail(METHOD, 'not-found', `Tab not found: ${String(tabId)}`);
		}
		const tabIds = request.runId && !request.tabId ? allTabs : [tabId];
		const found = find(agentId, tabIds, request.runId);

		if (request.action === 'run') {
			if (!request.runId) return run(agentId, tabId, request);
			if (!found) {
				return live.has(request.runId)
					? fail(METHOD, 'invalid', 'That run belongs to another tab.')
					: run(agentId, tabId, request);
			}
		}
		if (!found) {
			return fail(
				METHOD,
				'not-found',
				request.runId
					? `No shell command with run id ${request.runId}`
					: `No shell command has run in tab ${tabId}`
			);
		}
		const { entry } = found;
		const stored = entry.shellCommand.status;
		const interrupted = stored === 'running' && !found.run;
		// One the start's sweep could not store (`closeInterruptedShellCards()`).
		if (interrupted) {
			await storeCard(options, { agentId, tabId: found.tabId, entry: closedShellCard(entry) });
		}
		const answer = describe(found.tabId, entry, interrupted ? 'interrupted' : stored);

		if (request.action === 'stop') {
			if (stored === 'running' && found.run) kill(found.run);
			else if (!interrupted) {
				return fail(METHOD, 'rejected', `Shell command ${entry.id} is not running`);
			}
			return ok(answer);
		}
		if (request.action === 'run') return ok(answer);
		if (request.rawFrom !== undefined) {
			return ok({ ...answer, raw: entry.text.slice(request.rawFrom) });
		}
		const text = processCarriageReturns(stripAnsiCodes(entry.text)).replace(/\n$/, '');
		const { content, totalLines } = text
			? tailLines(text, request.tail ?? DEFAULT_CHAT_SHELL_TAIL_LINES)
			: { content: '', totalLines: 0 };
		return ok({ ...answer, output: content, totalLines });
	};
}
