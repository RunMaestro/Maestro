/**
 * useAcpConnectionCheck.ts
 *
 * "Test connection" of an ACP agent, on request only: it starts the agent. The result always
 * belongs to the settings on screen, so an edit takes an earlier result away.
 */

import { useRef, useState } from 'react';
import type {
	AcpConnectionRequest,
	AcpConnectionResult,
} from '../../../shared/acp/connection-check';
import { canonicalJson } from '../../../shared/canonicalJson';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { logger } from '../../utils/logger';

export interface AcpConnectionCheck {
	/** Null until these settings were tested. */
	result: AcpConnectionResult | null;
	isTesting: boolean;
	/** False without a command, or while an agent on another machine has no remote chosen. */
	canTest: boolean;
	test: () => void;
}

export function useAcpConnectionCheck(request: AcpConnectionRequest): AcpConnectionCheck {
	// Holds environment values, so never log it.
	const key = canonicalJson(request);
	const [testing, setTesting] = useState<string | null>(null);
	const [answer, setAnswer] = useState<{ key: string; result: AcpConnectionResult } | null>(null);

	const lastRun = useRef(0);

	const test = async () => {
		const run = ++lastRun.current;
		setTesting(key);
		setAnswer(null);
		let result: AcpConnectionResult;
		try {
			result = await window.maestro.agents.checkAcpConnection(request);
		} catch (error) {
			logger.error('The connection test of an ACP agent did not run', undefined, error);
			const message = ipcErrorMessage(error, 'The connection test did not run.');
			result = { ok: false, error: { type: 'unknown', message } };
		}
		// A test of earlier settings can end after one of newer settings began.
		if (run !== lastRun.current) return;
		setAnswer({ key, result });
		setTesting(null);
	};

	const remote = request.sessionSshRemoteConfig;
	return {
		result: answer?.key === key ? answer.result : null,
		isTesting: testing === key,
		canTest: !!request.customPath && (!remote?.enabled || !!remote.remoteId),
		test: () => void test(),
	};
}
