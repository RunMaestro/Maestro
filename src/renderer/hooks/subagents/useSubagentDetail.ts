import { useCallback, useEffect, useState } from 'react';
import type { AITab, Session } from '../../types';
import { ipcErrorMessage } from '../../../shared/serializeError';
import type { SubagentDetail, SubagentRecord } from '../../../shared/subagents/types';
import { readSubagentDetail } from '../../services/subagents';

export interface SubagentDetailRead {
	detail: SubagentDetail | null;
	loading: boolean;
	/** Why the transcript could not be read. The last one read, if any, stays in `detail`. */
	error: string | null;
	retry: () => void;
}

/**
 * One subagent's own transcript, read when `record` says there is one, and read
 * again each time it grew.
 */
export function useSubagentDetail(
	session: Session,
	tab: AITab,
	record: SubagentRecord | undefined
): SubagentDetailRead {
	const [detail, setDetail] = useState<SubagentDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [attempt, setAttempt] = useState(0);

	const toolCallId = record?.toolCallId;
	const version = `${tab.agentSessionId}:${record?.lastActivityAt}:${record?.ended}`;
	useEffect(() => {
		if (!toolCallId) return;
		let current = true;
		setLoading(true);
		readSubagentDetail(session, tab, toolCallId)
			.then(
				(read) => {
					if (!current) return;
					if (read) setDetail(read);
					setError(null);
				},
				(cause) => {
					if (current) setError(ipcErrorMessage(cause, 'The transcript could not be read'));
				}
			)
			.finally(() => {
				if (current) setLoading(false);
			});
		return () => {
			current = false;
		};
		// `session` and `tab` are new objects on every change of the transcript;
		// `version` names the changes that call for another read.
	}, [session.id, tab.id, toolCallId, version, attempt]);

	const retry = useCallback(() => setAttempt((count) => count + 1), []);
	return { detail, loading, error, retry };
}
