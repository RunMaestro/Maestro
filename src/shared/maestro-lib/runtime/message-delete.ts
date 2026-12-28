/**
 * Delete one message the person sent, with the reply that followed it, on a headless host
 * (`maestro-cli host`): the host half of the message's Delete for a hosted agent.
 *
 * The same order as a desktop's Delete (`deleteTabMessage()` in the renderer): the turn leaves the
 * agent's provider session first, so the agent forgets it, and only then the tab. A provider
 * session this host cannot edit is refused with the message left as it was, never deleted from
 * the tab alone: a message drawn as gone that the agent still remembers would be a lie.
 *
 * Claude Code is the provider this host can edit: its transcript is a JSONL file on this machine,
 * changed by the same pure edit a desktop applies (`removeClaudeMessagePair()`). Other providers'
 * edits live in the desktop's storage classes, which need Electron.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { resolveAgentAccountDir } from '../../agentAccountDir';
import { getAgentDisplayName } from '../../agentMetadata';
import { isRunningShellCard, SHELL_DELETE_REFUSAL } from '../../chatShellCommands';
import { messageDeletionSpan } from '../../messageDeletion';
import { isTranscriptParked, PARKED_TRANSCRIPT_UNREADABLE } from '../../parkedTranscript';
import { encodeClaudeProjectPath } from '../../pathUtils';
import { asRecord } from '../../typeGuards';
import type { AgentRepository } from '../agents/repository';
import { sshRecordOf } from '../agents/rules';
import type { ClientResult } from '../client/types';
import { logger } from '../host';
import type { MaestroPaths } from '../paths/resolve';
import { readAgentConfigsStore, readSettingsStore } from '../store/read-stores';
import type { AgentRecord, AITabRecord } from '../store/records';
import type { LogEntryRecord } from '../store/transcript';
import { removeClaudeMessagePair } from '../translation/claude-message-pair';
import { fail, ok } from './result';

const LOG_CONTEXT = 'MessageDelete';
const METHOD = 'tabs.deleteMessage' as const;

export interface RuntimeMessageDeleteOptions {
	paths: MaestroPaths;
	repository: Pick<AgentRepository, 'getAgent' | 'getTab' | 'deleteTranscriptEntries'>;
	/** The tab's transcript changed outside a turn: clients read it again. */
	transcriptChanged(agentId: string, tabId: string): void;
	/** Seams for tests. */
	deps?: {
		homeDir?(): string;
		env?: Record<string, string | undefined>;
	};
}

export type RuntimeMessageDelete = (
	agentId: string,
	tabId: string,
	messageId: string
) => Promise<ClientResult<{ removedIds: string[] }>>;

/** Whether a tab holds Grok history: its message ids are not native prompt indexes (as on a desktop). */
function holdsGrokHistory(agent: AgentRecord, tab: AITabRecord): boolean {
	// The tab's own provider when it switched (`resolveTurnProvider()`), read off an untyped record.
	const turnProvider = typeof tab.turnProvider === 'string' ? tab.turnProvider : agent.toolType;
	return agent.toolType === 'grok' || turnProvider === 'grok' || !!tab.providerSessions?.grok;
}

function isMissingFile(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export function createRuntimeMessageDelete(
	options: RuntimeMessageDeleteOptions
): RuntimeMessageDelete {
	const { paths, repository } = options;
	const homeDir = () => options.deps?.homeDir?.() ?? os.homedir();
	const env = () => options.deps?.env ?? process.env;

	/** The Claude account dir the agent's turns run under on this host, as its spawn resolves it. */
	function claudeAccountDir(agent: AgentRecord): string | undefined {
		const configs = readAgentConfigsStore(paths.agentConfigsFile);
		const providerConfig =
			asRecord(configs.status === 'ok' ? asRecord(configs.data.configs)?.[agent.toolType] : null) ??
			{};
		const settings = readSettingsStore(paths.settingsFile);
		const settingsData = settings.status === 'ok' ? settings.data : {};
		return resolveAgentAccountDir(
			{ toolType: agent.toolType, customEnvVars: agent.customEnvVars },
			{
				agentLevelEnvVars: asRecord(providerConfig.customEnvVars) as
					| Record<string, string>
					| undefined,
				globalShellEnvVars: asRecord(settingsData.shellEnvVars) as
					| Record<string, string>
					| undefined,
				env: env(),
				homeDir: homeDir(),
			}
		);
	}

	/**
	 * Take the turn out of the Claude transcript. Nothing to take (the file or the message was
	 * never written, as for a turn that failed before Claude recorded it) is not a failure: there is
	 * nothing in the agent's context to forget.
	 */
	async function removeFromClaudeSession(
		agent: AgentRecord,
		sessionId: string,
		message: LogEntryRecord
	): Promise<ClientResult<void>> {
		const accountDir = claudeAccountDir(agent);
		if (!accountDir || !agent.cwd) {
			return fail(METHOD, 'failed', "This host could not find the agent's Claude transcript.");
		}
		const file = path.join(
			accountDir,
			'projects',
			encodeClaudeProjectPath(agent.cwd),
			`${sessionId}.jsonl`
		);
		let content: string;
		try {
			content = await fs.readFile(file, 'utf-8');
		} catch (error) {
			if (isMissingFile(error)) return ok(undefined);
			throw error;
		}
		const removal = removeClaudeMessagePair(
			content,
			message.id,
			typeof message.text === 'string' ? message.text : undefined
		);
		if (!removal.found) return ok(undefined);
		// Beside the transcript, then over it: a write cut short must not leave it truncated.
		const temp = `${file}.maestro-delete.tmp`;
		await fs.writeFile(temp, removal.content, 'utf-8');
		await fs.rename(temp, file);
		logger.info(
			`Deleted a message pair from Claude session ${sessionId} (${removal.linesRemoved} lines)`,
			LOG_CONTEXT
		);
		return ok(undefined);
	}

	return async (agentId, tabId, messageId) => {
		const agent = repository.getAgent(agentId);
		if (!agent) return fail(METHOD, 'not-found', `No agent ${agentId}.`);
		const tab = repository.getTab(agentId, tabId);
		if (!tab) return fail(METHOD, 'not-found', `No tab ${tabId}.`);
		if (isTranscriptParked(tab)) return fail(METHOD, 'failed', PARKED_TRANSCRIPT_UNREADABLE);
		const logs = (Array.isArray(tab.logs) ? tab.logs : []) as LogEntryRecord[];
		const index = logs.findIndex((entry) => entry?.id === messageId);
		if (index === -1) return fail(METHOD, 'not-found', `No message ${messageId} in this tab.`);
		const message = logs[index];
		const isCard = asRecord(message.shellCommand) !== undefined;
		const span = isCard ? { from: index, to: index + 1 } : messageDeletionSpan(logs, index);
		if (logs.slice(span.from, span.to).some(isRunningShellCard)) {
			return fail(METHOD, 'rejected', SHELL_DELETE_REFUSAL);
		}
		// A `!command` card stands alone: the agent never saw it, so there is no reply to take with it.
		if (isCard) {
			const written = await repository.deleteTranscriptEntries(agentId, tabId, [messageId]);
			if (!written.ok) return written;
			options.transcriptChanged(agentId, tabId);
			return ok({ removedIds: [messageId] });
		}
		if (message.source !== 'user') {
			return fail(
				METHOD,
				'invalid',
				'Only a message the person sent can be deleted, with the reply that followed it.'
			);
		}
		if (holdsGrokHistory(agent, tab)) {
			return fail(
				METHOD,
				'unsupported',
				'Maestro cannot safely delete or edit Grok native history. This conversation is unchanged.'
			);
		}

		// `agentSessionId` always belongs to the agent's own provider; parked providers keep theirs.
		const sessionId = typeof tab.agentSessionId === 'string' ? tab.agentSessionId : '';
		if (sessionId) {
			if (sshRecordOf(agent.sessionSshRemoteConfig)?.enabled === true) {
				return fail(
					METHOD,
					'unsupported',
					'This host runs the agent over SSH and cannot edit its provider history yet. The message is unchanged.'
				);
			}
			if (agent.toolType !== 'claude-code') {
				return fail(
					METHOD,
					'unsupported',
					`This host cannot edit ${getAgentDisplayName(agent.toolType)} history yet. The message is unchanged.`
				);
			}
			try {
				const removed = await removeFromClaudeSession(agent, sessionId, message);
				if (!removed.ok) return removed;
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				logger.warn(`A message pair was not deleted from ${sessionId}: ${reason}`, LOG_CONTEXT);
				return fail(
					METHOD,
					'failed',
					`It remains in the agent's context: the Claude transcript could not be edited (${reason}).`
				);
			}
		}

		const removedIds = logs.slice(span.from, span.to).map((entry) => entry.id);
		const written = await repository.deleteTranscriptEntries(agentId, tabId, removedIds);
		if (!written.ok) return written;
		options.transcriptChanged(agentId, tabId);
		return ok({ removedIds });
	};
}
