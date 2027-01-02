/**
 * useAgentCommandCheck.ts
 *
 * Whether the command an ACP agent names can be found where that agent runs. The main
 * process looks on this machine, or on the SSH remote. The answer always belongs to the
 * command on screen: while a new one is being typed there is no answer, never the last one.
 */

import { useCallback, useEffect, useState } from 'react';
import { useDebouncedValue } from '../utils/useThrottle';
import { logger } from '../../utils/logger';

/** Long enough that half a name is not looked up on a remote. */
export const AGENT_COMMAND_CHECK_DELAY_MS = 400;

export interface AgentCommandCheck {
	/** True found, false missing, null not known (not checked yet, or no answer). */
	found: boolean | null;
	isChecking: boolean;
	/** Look again. The current answer stays until the new one lands. */
	recheck: () => void;
}

export interface AgentCommandLocation {
	/** The agent runs on another machine. With no remote chosen yet, nothing is checked. */
	isSshEnabled?: boolean;
	sshRemoteId?: string;
}

export function useAgentCommandCheck(
	command: string,
	{ isSshEnabled = false, sshRemoteId: chosenRemoteId }: AgentCommandLocation = {}
): AgentCommandCheck {
	const sshRemoteId = isSshEnabled ? chosenRemoteId : undefined;
	const wanted = isSshEnabled && !sshRemoteId ? '' : command.trim();
	const settled = useDebouncedValue(wanted, AGENT_COMMAND_CHECK_DELAY_MS);
	const [answer, setAnswer] = useState<{ key: string; found: boolean | null } | null>(null);
	const [isChecking, setIsChecking] = useState(false);
	const [nonce, setNonce] = useState(0);

	useEffect(() => {
		if (!settled) {
			setIsChecking(false);
			return;
		}
		let stale = false;
		const settle = (found: boolean | null) => {
			if (stale) return;
			setAnswer({ key: checkKey(settled, sshRemoteId), found });
			setIsChecking(false);
		};
		setIsChecking(true);
		window.maestro.agents
			.checkCommand(settled, sshRemoteId)
			.then(settle)
			.catch((error: unknown) => {
				logger.error('Failed to check an agent command', undefined, error);
				settle(null);
			});
		return () => {
			stale = true;
		};
	}, [settled, sshRemoteId, nonce]);

	const recheck = useCallback(() => setNonce((n) => n + 1), []);
	const found =
		wanted && answer?.key === checkKey(wanted, sshRemoteId) ? (answer?.found ?? null) : null;
	return { found, isChecking, recheck };
}

function checkKey(command: string, sshRemoteId: string | undefined): string {
	return JSON.stringify([sshRemoteId ?? null, command]);
}
