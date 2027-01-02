/** Stored-agent scope for the start-context report: identity in, stores and worker pool here. */
import { resolveAgentAccountDir } from './agents/provider-account-dirs';
import { collectStartContext } from './start-context';
import { getLiveSessions } from './stores/getters';
import { runTranscriptParse } from './transcript-parse/transcript-parse-pool';
import type { StartContextReport } from '../shared/startContext';

/** The only input is a stored identity, never a path the renderer supplies. */
export async function readStoredAgentStartContext(agentId: string): Promise<StartContextReport> {
	const sessions = getLiveSessions();
	const stored = sessions.find((session) => session.id === agentId);
	if (!stored) throw new Error('The selected agent is no longer available');
	const cwd = stored.cwd || stored.projectRoot;
	if (typeof cwd !== 'string') throw new Error('The agent has no working directory');
	const remote = !!(stored.sessionSshRemoteConfig?.enabled || stored.sshRemoteId);
	return collectStartContext(
		{
			toolType: String(stored.toolType),
			cwd,
			accountDir: remote ? undefined : resolveAgentAccountDir(agentId, { sessions }),
			remote,
		},
		{ parse: runTranscriptParse }
	);
}
