/** Answers `maestro-cli subagents`, from the tree and the file reads the Right Bar tab shows. */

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
	readSubagentDetail,
	refreshSubagentRecords,
	subagentsEnabled,
	tabSubagentTree,
} from './subagents';

export async function runRemoteSubagentsCommand(
	request: SubagentsCommandRequest
): Promise<SubagentsCommandResult> {
	if (!subagentsEnabled()) return { success: false, error: 'The Subagents plugin is off' };
	const { sessionId, tabId } = request;
	const loaded = await ensureTabTranscript(sessionId, tabId);
	await refreshSubagentRecords(sessionId, tabId);

	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const tab = session?.aiTabs?.find((candidate) => candidate.id === tabId);
	if (!session || !tab) return { success: false, error: `AI tab not found: ${tabId}` };
	if (!loaded) return { success: false, error: PARKED_TRANSCRIPT_UNREADABLE };

	const tree = tabSubagentTree(session, tab);
	const readError = currentRead(tab, useSubagentStore.getState().reads)?.error ?? undefined;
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
