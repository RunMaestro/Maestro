/**
 * The far end of `maestro-cli dispatch --shell` and `maestro-cli shell`.
 *
 * Command mode (`!`) for a caller that is not at the composer. A run goes
 * through `dispatchShellCommand`, the exact path a typed `!command` takes, so it
 * lands as the same live card and in the same recall history. A read or a stop
 * works on ANY card in the agent, including one the user started.
 */

import type { AITab, LogEntry, Session } from '../types';
import type {
	ChatShellCommandRequest,
	ChatShellCommandResult,
	ChatShellRun,
} from '../../shared/chatShellCommands';
import { isTranscriptParked, PARKED_TRANSCRIPT_UNREADABLE } from '../../shared/parkedTranscript';
import { DEFAULT_CHAT_SHELL_TAIL_LINES } from '../../shared/chatShellCommands';
import { processCarriageReturns, stripAnsiCodes, tailLines } from '../../shared/stringUtils';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';
import { getActiveTab, hasActiveWizard } from '../utils/tabHelpers';
import { jumpToAgent } from './agentNavigation';
import { followHostedShellCommand } from './hostedShellCommand';
import { hostTabForInput, hostedTargetOf } from './hostedTurns';
import { withTabTranscript } from './parkedTranscripts';
import { cancelShellCommand, dispatchShellCommand, isShellCommandRunning } from './shellCommand';

type ShellEntry = LogEntry & { shellCommand: NonNullable<LogEntry['shellCommand']> };

type FoundRun = { tab: AITab; entry: ShellEntry } | { error: ChatShellCommandResult };

function isShellEntry(entry: LogEntry): entry is ShellEntry {
	return entry.shellCommand !== undefined;
}

function describeRun(tab: AITab, entry: ShellEntry): ChatShellRun {
	const { command, cwd, status, exitCode, durationMs, truncated } = entry.shellCommand;
	return {
		runId: entry.id,
		tabId: tab.id,
		command,
		cwd,
		status: status === 'running' && !isShellCommandRunning(entry.id) ? 'interrupted' : status,
		...(exitCode !== undefined ? { exitCode } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(truncated ? { truncated } : {}),
	};
}

/** Plain text of a card's output: no escape sequences, progress bars collapsed. */
function readOutput(entry: ShellEntry, tail: number): { output: string; totalLines: number } {
	const text = processCarriageReturns(stripAnsiCodes(entry.text)).replace(/\n$/, '');
	if (text === '') return { output: '', totalLines: 0 };
	const { content, totalLines } = tailLines(text, tail);
	return { output: content, totalLines };
}

function readRun(
	tab: AITab,
	entry: ShellEntry,
	request: ChatShellCommandRequest
): ChatShellCommandResult {
	const run = describeRun(tab, entry);
	return {
		success: true,
		run:
			request.rawFrom !== undefined
				? { ...run, raw: entry.text.slice(request.rawFrom) }
				: { ...run, ...readOutput(entry, request.tail ?? DEFAULT_CHAT_SHELL_TAIL_LINES) },
	};
}

/** The tab a request names, else the agent's active AI tab. Never a substitute for a bad id. */
function resolveTab(session: Session, tabId: string | undefined): AITab | undefined {
	return tabId ? session.aiTabs.find((t) => t.id === tabId) : getActiveTab(session);
}

/**
 * Find the run a request means. An id is looked up across every tab of the
 * agent (or only the named one); with no id it is the newest run in the tab.
 */
function findRun(session: Session, request: ChatShellCommandRequest): FoundRun {
	const named = resolveTab(session, request.tabId);
	if (!named) return { error: tabNotFound(request.tabId) };

	const tabs = request.runId && !request.tabId ? session.aiTabs : [named];
	for (const tab of tabs) {
		const runs = tab.logs.filter(isShellEntry);
		const entry = request.runId
			? runs.find((run) => run.id === request.runId)
			: runs[runs.length - 1];
		if (entry) return { tab, entry };
	}
	return {
		error: {
			success: false,
			error: request.runId
				? `No shell command with run id ${request.runId}`
				: `No shell command has run in tab ${named.id}`,
			code: 'RUN_NOT_FOUND',
		},
	};
}

/**
 * The same search in the transcripts the agent keeps on disk, one file at a time and without loading
 * any tab. Null when no parked tab has the run; an unreadable file is an error, never "no such run".
 */
async function findParkedRun(
	session: Session,
	request: ChatShellCommandRequest
): Promise<FoundRun | null> {
	const named = resolveTab(session, request.tabId);
	const tabs = request.runId && !request.tabId ? session.aiTabs : named ? [named] : [];
	for (const tab of tabs.filter(isTranscriptParked)) {
		const whole = await withTabTranscript(session, tab.id);
		if (!whole) return { error: { success: false, error: PARKED_TRANSCRIPT_UNREADABLE } };
		const found = findRun(whole, { ...request, tabId: tab.id });
		if (!('error' in found)) return found;
	}
	return null;
}

function tabNotFound(tabId: string | undefined): ChatShellCommandResult {
	return {
		success: false,
		error: tabId ? `Tab not found: ${tabId}` : 'This agent has no AI tab',
		code: 'TAB_NOT_FOUND',
	};
}

/** Named runs on their way to a card (a hosted agent's tab may be opened first), by run id. */
const starting = new Map<string, Promise<ChatShellCommandResult>>();

/** Start a run, or join the one its caller already asked for under the same id. */
function startRunOnce(
	session: Session,
	request: ChatShellCommandRequest
): Promise<ChatShellCommandResult> {
	const { runId } = request;
	if (!runId) return startRun(session, request);
	const running = starting.get(runId);
	if (running) return running;
	const started = startRun(session, request).finally(() => starting.delete(runId));
	starting.set(runId, started);
	return started;
}

async function startRun(
	session: Session,
	request: ChatShellCommandRequest
): Promise<ChatShellCommandResult> {
	const tab = resolveTab(session, request.tabId);
	if (!tab) return tabNotFound(request.tabId);
	if (!request.command) return { success: false, error: 'shell run requires a command' };
	// A caller that names its run may ask twice (its first answer was lost): the run it has is the
	// answer, never a second one.
	if (request.runId) {
		// In any tab: a hosted agent's host may have run it in another than the one asked for.
		const known = findRun(session, { ...request, action: 'read', tabId: undefined });
		if (!('error' in known)) return { success: true, run: describeRun(known.tab, known.entry) };
	}
	// The wizard's conversation replaces the transcript, so the card would be
	// invisible. The composer has no command mode there either.
	if (hasActiveWizard(tab)) {
		return {
			success: false,
			error: `Tab ${tab.id} is running the wizard, which has no command mode`,
			code: 'DISPATCH_REFUSED',
		};
	}

	// A hosted agent runs it in one of its host's tabs, which may have to be opened first.
	const host = hostedTargetOf(session);
	const placed = host ? await hostTabForInput(session, host, tab.id) : undefined;
	if (placed === null) {
		return { success: false, error: 'The agent’s host could not open the tab' };
	}
	const tabId = placed?.hostTabId ?? tab.id;

	const background = request.background === true;
	if (!background) jumpToAgent(session.id, { tabId });

	// The card is appended synchronously, so the id is readable the moment this
	// returns. The run itself is not awaited: it can outlive any reply window.
	const runId = request.runId ?? generateId();
	dispatchShellCommand({
		session: currentSession(session.id) ?? session,
		tabId,
		command: request.command,
		request: request.request,
		originHost: request.originHost,
		logId: runId,
		reveal: !background,
	}).catch((error) => {
		logger.error('[remoteShellCommand] Shell command run failed', undefined, error);
	});

	const started = findRun(currentSession(session.id) ?? session, {
		action: 'read',
		sessionId: session.id,
		tabId,
		runId,
	});
	return 'error' in started
		? started.error
		: { success: true, run: describeRun(started.tab, started.entry) };
}

function currentSession(sessionId: string): Session | undefined {
	return selectSessionById(sessionId)(useSessionStore.getState());
}

/** Run one chat shell verb. Answers rather than throws for every expected miss. */
export async function runRemoteChatShellCommand(
	request: ChatShellCommandRequest
): Promise<ChatShellCommandResult> {
	const session = currentSession(request.sessionId);
	if (!session) {
		return {
			success: false,
			error: `Session not found: ${request.sessionId}`,
			code: 'SESSION_NOT_FOUND',
		};
	}

	if (request.action === 'run') return startRunOnce(session, request);

	const inMemory = findRun(session, request);
	const found = 'error' in inMemory ? await findParkedRun(session, request) : inMemory;
	if (!found) return ('error' in inMemory && inMemory.error) || tabNotFound(request.tabId);
	if ('error' in found) return found.error;
	const { tab, entry } = found;

	if (request.action === 'read') {
		// The card of a command on the agent's host says what was last read of it: read on.
		if (entry.shellCommand.status === 'running') await followHostedShellCommand(entry.id);
		const current = findRun(currentSession(session.id) ?? session, { ...request, runId: entry.id });
		// A card read from a parked transcript ended long ago: what was read is what there is.
		if ('error' in current) return readRun(tab, entry, request);
		return readRun(current.tab, current.entry, request);
	}

	if (!(await cancelShellCommand(entry.id))) {
		return {
			success: false,
			error:
				hostedTargetOf(session) && entry.shellCommand.status === 'running'
					? `Shell command ${entry.id} could not be stopped on its host`
					: `Shell command ${entry.id} is not running`,
			code: 'DISPATCH_REFUSED',
		};
	}
	return { success: true, run: describeRun(tab, entry) };
}
