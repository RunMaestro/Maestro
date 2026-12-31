import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { getHistoryManager } from '../../history-manager';
import { isEncoreFeatureEnabled } from '../../../shared/encoreFeatureDefaults';
import { isAgentDormant } from '../../../shared/agentVisibility';

export function registerDirectorNotesCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getProcessManager' | 'sessionsStore' | 'settingsStore'>
): void {
	const { getProcessManager, sessionsStore, settingsStore } = deps;

	server.registerCallbacks({
		generateDirectorNotesSynopsis: async (
			lookbackDays: number,
			provider: string,
			remoteCaller: boolean
		) => {
			// Same refusal the desktop IPC handler makes: a switched-off feature
			// spawns no synopsis agent, whoever asks.
			if (!isEncoreFeatureEnabled(settingsStore, 'directorNotes')) {
				return {
					success: false,
					synopsis: '',
					error:
						"Director's Notes is turned off. Run `maestro-cli encore enable directorNotes` first.",
				};
			}
			const processManager = getProcessManager();
			if (!processManager) {
				return {
					success: false,
					synopsis: '',
					error: 'Process manager not available',
				};
			}

			const { AgentDetector } = await import('../../agents');
			const { getAgentConfigsStore } = await import('../../stores');
			const { generateDirectorNotesSynopsis, readConfiguredIdealEndState, readSynopsisDigests } =
				await import('../../utils/director-notes-synopsis');

			// Build session name map, excluding dormant agents (Pianola with its flag off).
			const storedSessions = sessionsStore.get('sessions', []) as Array<{
				id: string;
				name?: string;
				isPianola?: boolean;
			}>;
			const encoreFeatures = settingsStore.get('encoreFeatures');
			const dormantIds = new Set<string>();
			const sessionNameMap = new Map<string, string>();
			for (const s of storedSessions) {
				if (isAgentDormant(s, encoreFeatures)) {
					if (s.id) dormantIds.add(s.id);
					continue;
				}
				if (s.id && s.name) sessionNameMap.set(s.id, s.name);
			}

			return generateDirectorNotesSynopsis({
				lookbackDays,
				provider: provider as any,
				processManager,
				agentDetector: new AgentDetector(),
				agentConfigsStore: getAgentConfigsStore(),
				historyManager: getHistoryManager(),
				sessionNameMap,
				excludeSessionIds: dormantIds,
				idealEndState: readConfiguredIdealEndState(settingsStore),
				computerHistoryDigests: await readSynopsisDigests({
					settingsStore,
					lookbackDays,
					remoteCaller,
				}),
				parseNarrative: false,
				emptyResponseError: 'Agent returned an empty response.',
				log: false,
			});
		},
	});
}
