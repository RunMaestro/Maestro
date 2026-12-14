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
import { DEFAULT_CHAT_SHELL_TAIL_LINES } from '../../shared/chatShellCommands';
import { processCarriageReturns, stripAnsiCodes, tailLines } from '../../shared/stringUtils';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';
import { getActiveTab, hasActiveWizard } from '../utils/tabHelpers';
import { jumpToAgent } from './agentNavigation';
import { cancelShellCommand, dispatchShellCommand, isShellCommandRunning } from './shellCommand';

type ShellEntry = LogEntry & { shellCommand: NonNullable<LogEntry['shellCommand']> };

function isShellEntry(entry: LogEntry): entry is ShellEntry {
	return entry.shellCommand !== undefined;
}

function describeRun(tab: AITab, entry: ShellEntry): ChatShellRun {
	const { command, cwd, remoteName, status, exitCode, durationMs, truncated } = entry.shellCommand;
	return {
		runId: entry.id,
		tabId: tab.id,
		command,
		cwd,
		...(remoteName ? { remoteName } : {}),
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

/** The tab a request names, else the agent's active AI tab. Never a substitute for a bad id. */
function resolveTab(session: Session, tabId: string | undefined): AITab | undefined {
	return tabId ? session.aiTabs.find((t) => t.id === tabId) : getActiveTab(session);
}

/**
 * Find the run a request means. An id is looked up across every tab of the
 * agent (or only the named one); with no id it is the newest run in the tab.
 */
function findRun(
	session: Session,
	request: ChatShellCommandRequest
): { tab: AITab; entry: ShellEntry } | { error: ChatShellCommandResult } {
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

function tabNotFound(tabId: string | undefined): ChatShellCommandResult {
	return {
		success: false,
		error: tabId ? `Tab not found: ${tabId}` : 'This agent has no AI tab',
		code: 'TAB_NOT_FOUND',
	};
}

function startRun(session: Session, request: ChatShellCommandRequest): ChatShellCommandResult {
	const tab = resolveTab(session, request.tabId);
	if (!tab) return tabNotFound(request.tabId);
	if (!request.command) return { success: false, error: 'shell run requires a command' };
	// The wizard's conversation replaces the transcript, so the card would be
	// invisible. The composer has no command mode there either.
	if (hasActiveWizard(tab)) {
		return {
			success: false,
			error: `Tab ${tab.id} is running the wizard, which has no command mode`,
			code: 'DISPATCH_REFUSED',
		};
	}

	const background = request.background === true;
	if (!background) jumpToAgent(session.id, { tabId: tab.id });

	// The card is appended synchronously, so the id is readable the moment this
	// returns. The run itself is not awaited: it can outlive any reply window.
	const runId = generateId();
	dispatchShellCommand({
		session,
		tabId: tab.id,
		command: request.command,
		logId: runId,
		reveal: !background,
	}).catch((error) => {
		logger.error('[remoteShellCommand] Shell command run failed', undefined, error);
	});

	const started = findRun(currentSession(session.id) ?? session, {
		action: 'read',
		sessionId: session.id,
		tabId: tab.id,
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

	if (request.action === 'run') return startRun(session, request);

	const found = findRun(session, request);
	if ('error' in found) return found.error;
	const { tab, entry } = found;

	if (request.action === 'read') {
		return {
			success: true,
			run: {
				...describeRun(tab, entry),
				...readOutput(entry, request.tail ?? DEFAULT_CHAT_SHELL_TAIL_LINES),
			},
		};
	}

	if (!(await cancelShellCommand(entry.id))) {
		return { success: false, error: `Shell command ${entry.id} is not running` };
	}
	return { success: true, run: describeRun(tab, entry) };
}
