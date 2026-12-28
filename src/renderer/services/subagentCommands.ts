/** Answers `maestro-cli subagents`, from the tree and the file reads the Right Bar tab shows. */

import { encoreDisabledMessage } from '../../shared/encoreFeatureDefaults';
import { PARKED_TRANSCRIPT_UNREADABLE } from '../../shared/parkedTranscript';
import { ipcErrorMessage } from '../../shared/serializeError';
import { matchId } from '../../shared/matchId';
import { subagentContent } from '../../shared/subagents/subagentTree';
import {
	subagentSummary,
	type SubagentsCommandRequest,
	type SubagentsCommandResult,
} from '../../shared/subagentCommands';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { useSubagentStore } from '../stores/subagentStore';
import { ensureTabTranscript } from './parkedTranscripts';
import {
	currentRead,
	readsSubagentFiles,
	readSubagentDetail,
	refreshSubagentRecords,
	subagentsEnabled,
	tabSubagentTree,
} from './subagents';

/** Reads made for one command, when the tab's conversation is replaced during the read. */
const MAX_READS = 3;

/** The tab with its files read for the conversation it is in now, or why they were not. */
async function readTab(sessionId: string, tabId: string) {
	for (let reads = 1; ; reads++) {
		await refreshSubagentRecords(sessionId, tabId);
		const session = selectSessionById(sessionId)(useSessionStore.getState());
		const tab = session?.aiTabs?.find((candidate) => candidate.id === tabId);
		if (!session || !tab || !readsSubagentFiles(session, tab)) return { session, tab };
		const read = currentRead(tab, useSubagentStore.getState().reads);
		if (read) return { session, tab, readError: read.error ?? undefined };
		if (reads === MAX_READS) {
			return { session, tab, readError: 'The conversation changed while its subagents were read' };
		}
	}
}

export async function runRemoteSubagentsCommand(
	request: SubagentsCommandRequest
): Promise<SubagentsCommandResult> {
	if (!subagentsEnabled()) return { success: false, error: encoreDisabledMessage('subagents') };
	const { sessionId, tabId } = request;
	const loaded = await ensureTabTranscript(sessionId, tabId);
	const { session, tab, readError } = await readTab(sessionId, tabId);
	if (!session || !tab) return { success: false, error: `AI tab not found: ${tabId}` };
	if (!loaded) return { success: false, error: PARKED_TRANSCRIPT_UNREADABLE };

	const tree = tabSubagentTree(session, tab);
	if (request.action === 'list') {
		return {
			success: true,
			subagents: tree.nodes.map(subagentSummary),
			runningCount: tree.runningCount,
			readError,
		};
	}

	const matched = matchId(tree.nodes, request.subagentId ?? '', (node) => node.id, 'subagent');
	if (!matched.ok) return { success: false, error: matched.error };
	const node = matched.item;
	const read = await readSubagentDetail(session, tab, node.id).then(
		(detail) => ({ detail, error: readError }),
		(cause) => ({
			detail: null,
			error: ipcErrorMessage(cause, 'The subagent transcript could not be read'),
		})
	);
	return {
		success: true,
		subagent: { ...subagentSummary(node), ...subagentContent(node, read.detail) },
		source: read.detail ? 'transcript' : 'tab',
		readError: read.error,
	};
}
