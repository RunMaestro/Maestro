import type { TranslationReport } from '../../../shared/maestro-lib/translation/types';
import { randomUUID } from 'crypto';
import { AGENT_CREATION_REPLY_MS } from '../../../shared/agentConstants';
import {
	isStationPointer,
	STATION_AGENT_REMOVAL_REFUSAL,
} from '../../../shared/maestro-lib/agents/lift-pointer';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { StoredSession } from '../../stores/types';
import { createRendererBridge } from './remoteRequest';

export function registerSessionCrudCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow' | 'sessionsStore'>
): void {
	const { getMainWindow, sessionsStore } = deps;
	const bridge = createRendererBridge(getMainWindow);

	// Forward `background` so `create-agent --background` doesn't steal focus
	// from whoever is working (issue #1496).
	server.setCreateSessionCallback((name, toolType, cwd, groupId, config, background) => {
		const newAgentId = randomUUID();
		return bridge.request<{ sessionId: string } | null>('createSession', 'remote:createSession', {
			fallback: null,
			parse: (r) => (r || null) as { sessionId: string } | null,
			responseId: newAgentId,
			timeoutMs: AGENT_CREATION_REPLY_MS,
			timeoutError: () =>
				new Error(`Creation of agent ${newAgentId} is unconfirmed. Check that ID before retrying.`),
			send: (win, responseChannel) =>
				win.webContents.send(
					'remote:createSession',
					name,
					toolType,
					cwd,
					groupId,
					{ ...config, newAgentId },
					responseChannel,
					background === true
				),
		});
	});

	server.setCreateWorktreeSessionCallback((parentSessionId: string, config, background?: boolean) =>
		bridge.request<{ success: boolean; sessionId?: string; error?: string }>(
			'createWorktreeSession',
			'remote:createWorktreeSession',
			{
				fallback: { success: false, error: 'No response' },
				unavailableFallback: { success: false, error: 'Main window not available' },
				webContentsUnavailableFallback: { success: false, error: 'Web contents not available' },
				timeoutFallback: {
					success: false,
					error: `Creation of worktree ${config.branchName} is unconfirmed. Check that branch before retrying.`,
				},
				parse: (r) =>
					(r || { success: false, error: 'No response' }) as {
						success: boolean;
						sessionId?: string;
						error?: string;
					},
				timeoutMs: AGENT_CREATION_REPLY_MS,
				timeoutLogDetail: `for parent ${parentSessionId}`,
				send: (win, responseChannel) =>
					win.webContents.send(
						'remote:createWorktreeSession',
						parentSessionId,
						config,
						responseChannel,
						background === true
					),
			}
		)
	);

	// Refuse station-owned rows before dispatching ordinary removals to the renderer.
	server.setDeleteSessionCallback(async (sessionId: string) => {
		const session = sessionsStore
			.get<StoredSession[]>('sessions', [])
			.find((row) => row.id === sessionId);
		if (!session) return { success: false, error: 'Agent not found' };
		if (isStationPointer(session.liftedTo)) {
			return { success: false, error: STATION_AGENT_REMOVAL_REFUSAL };
		}
		if (!bridge.send('deleteSession', 'remote:deleteSession', sessionId)) {
			return {
				success: false,
				error: getMainWindow() ? 'Desktop renderer unavailable' : 'Desktop window unavailable',
			};
		}
		return { success: true };
	});

	server.setRenameSessionCallback((sessionId: string, newName: string) =>
		bridge.request<boolean>('renameSession', 'remote:renameSession', {
			args: [sessionId, newName],
			fallback: false,
			parse: (r) => (r ?? false) as boolean,
			timeoutMs: 5000,
			timeoutLogDetail: `for session ${sessionId}`,
		})
	);

	const parseStructuredUpdate = (raw: unknown): { success: boolean; error?: string } => {
		const result = raw as { success?: boolean; error?: string } | undefined;
		return { success: Boolean(result?.success), error: result?.error };
	};

	server.setUpdateSessionCwdCallback((sessionId: string, newCwd: string) =>
		bridge.request<{ success: boolean; error?: string }>(
			'updateSessionCwd',
			'remote:updateSessionCwd',
			{
				args: [sessionId, newCwd],
				fallback: { success: false },
				unavailableFallback: { success: false, error: 'Desktop window unavailable' },
				webContentsUnavailableFallback: { success: false, error: 'Desktop renderer unavailable' },
				timeoutFallback: { success: false, error: 'Renderer did not respond in time' },
				parse: parseStructuredUpdate,
				timeoutMs: 5000,
				timeoutLogDetail: `for session ${sessionId}`,
			}
		)
	);

	server.setUpdateSessionSshCallback((sessionId: string, sshPatch: Record<string, unknown>) =>
		bridge.request<{ success: boolean; error?: string }>(
			'updateSessionSsh',
			'remote:updateSessionSsh',
			{
				args: [sessionId, sshPatch],
				fallback: { success: false },
				unavailableFallback: { success: false, error: 'Desktop window unavailable' },
				webContentsUnavailableFallback: { success: false, error: 'Desktop renderer unavailable' },
				timeoutFallback: { success: false, error: 'Renderer did not respond in time' },
				parse: parseStructuredUpdate,
				timeoutMs: 5000,
				timeoutLogDetail: `for session ${sessionId}`,
			}
		)
	);

	server.setUpdateSessionConfigCallback(
		(sessionId: string, configPatch: Record<string, unknown>) => {
			const migration =
				typeof configPatch.toolType === 'string' || typeof configPatch.migrationAction === 'string';
			return bridge.request<TranslationReport>(
				'updateSessionConfig',
				'remote:updateSessionConfig',
				{
					args: [sessionId, configPatch],
					fallback: { success: false },
					unavailableFallback: { success: false, error: 'Desktop window unavailable' },
					webContentsUnavailableFallback: { success: false, error: 'Desktop renderer unavailable' },
					timeoutFallback: {
						success: false,
						error: migration
							? 'Provider migration response timed out. The operation may still be running; query --migration status before retrying.'
							: 'Renderer did not respond in time',
					},
					parse: (raw) => {
						const result = raw as TranslationReport | undefined;
						return {
							success: Boolean(result?.success),
							error: result?.error,
							plan: result?.plan,
							result: result?.result,
						};
					},
					// Leave time for this report to reach the CLI before its migration deadline.
					timeoutMs: migration ? 110000 : 5000,
					timeoutLogDetail: `for session ${sessionId}`,
				}
			);
		}
	);
}
