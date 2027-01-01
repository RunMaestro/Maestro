/**
 * Running a goal run's verify command from the renderer.
 *
 * Two callers: the goal runner, when the agent claims completion, and the Test
 * button in the Auto Run dialog. Each check is held under a key so Stop can end
 * it. The command runs in the main process, on the agent's own host.
 */

import type { GoalVerifyResult } from '../../shared/goalDriven/types';
import { ipcErrorMessage } from '../../shared/serializeError';
import type { Session } from '../types';
import { generateId } from '../utils/ids';
import { captureException } from '../utils/sentry';

/** The check each key is running: how to end it from here. */
const active = new Map<string, () => void>();

/** The key a goal run's own check is held under. */
export function goalRunVerifyKey(sessionId: string): string {
	return `run:${sessionId}`;
}

/**
 * Run a verify command as `session` would. Resolves with the result, or `null`
 * when it was cancelled. A check that could not be made at all comes back as a
 * failed one, so it can never pass a run.
 */
export async function runVerifyCommand(
	key: string,
	session: Pick<Session, 'id' | 'toolType' | 'cwd' | 'customEnvVars' | 'sessionSshRemoteConfig'>,
	command: string
): Promise<GoalVerifyResult | null> {
	const id = generateId();
	const startTime = Date.now();

	// Settles on cancel without waiting for the main process, so Stop still works
	// if the reply never arrives (a browser client that lost its connection).
	const cancelled = new Promise<null>((resolve) => {
		active.set(key, () => {
			resolve(null);
			void window.maestro.autorun.cancelVerifyCommand(id).catch((error) => {
				captureException(error, { extra: { operation: 'goalVerify:cancel' } });
			});
		});
	});
	const end = active.get(key);

	try {
		const checked = window.maestro.autorun
			.runVerifyCommand({
				id,
				ownerAgentId: session.id,
				command,
				toolType: session.toolType,
				cwd: session.cwd,
				customEnvVars: session.customEnvVars,
				sshConfig: session.sessionSshRemoteConfig,
			})
			.catch((error: unknown): GoalVerifyResult => {
				captureException(error, { extra: { operation: 'goalVerify:run' } });
				const message = ipcErrorMessage(error);
				return {
					command,
					status: 'spawn-error',
					exitCode: null,
					durationMs: Date.now() - startTime,
					output: '',
					error: message,
					fingerprint: message,
				};
			});
		return await Promise.race([checked, cancelled]);
	} finally {
		if (active.get(key) === end) active.delete(key);
	}
}

/** Stop the check held under `key`. Does nothing when none is running. */
export function cancelVerifyCommand(key: string): void {
	const end = active.get(key);
	active.delete(key);
	end?.();
}
