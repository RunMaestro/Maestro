import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { getHistoryManager } from '../../history-manager';
import { isEncoreFeatureEnabled } from '../../../shared/encoreFeatureDefaults';
import { isAgentDormant } from '../../../shared/agentVisibility';
import type { SynopsisProviderChoice } from '../../../shared/directorNotesProvider';

export function registerDirectorNotesCallbacks(
	server: WebServer,
	deps: Pick<
		WebServerFactoryDependencies,
		'getProcessManager' | 'getAgentDetector' | 'sessionsStore' | 'settingsStore'
	>
): void {
	const { getProcessManager, getAgentDetector, sessionsStore, settingsStore } = deps;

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

			// The app's own detector, not a new one: it carries the custom binary paths
			// from the agent configs, so the CLI runs the binary the desktop runs.
			const agentDetector = getAgentDetector();
			if (!agentDetector) {
				return {
					success: false,
					synopsis: '',
					error: 'Agent detector not available',
				};
			}

			const { getAgentConfigsStore } = await import('../../stores');
			const {
				generateDirectorNotesSynopsis,
				readConfiguredIdealEndState,
				readConfiguredSynopsisOverrides,
				readSynopsisDigests,
			} = await import('../../utils/director-notes-synopsis');
			const providerChoice = provider as SynopsisProviderChoice;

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
				provider: providerChoice,
				...readConfiguredSynopsisOverrides(settingsStore, providerChoice),
				processManager,
				agentDetector,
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
