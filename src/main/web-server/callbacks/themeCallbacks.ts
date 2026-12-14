import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { getThemeById } from '../../themes';
import { getHistoryManager } from '../../history-manager';

export function registerThemeCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'settingsStore'>
): void {
	const { settingsStore } = deps;

	server.registerCallbacks({
		getTheme: () => {
			const themeId = settingsStore.get('activeThemeId', 'dracula');
			return getThemeById(themeId);
		},

		getBionifyReadingMode: () => settingsStore.get<boolean>('bionifyReadingMode', false),

		getCustomCommands: () =>
			settingsStore.get('customAICommands', []) as Array<{
				id: string;
				command: string;
				description: string;
				prompt: string;
			}>,

		getHistory: async (projectPath?: string, sessionId?: string) => {
			const historyManager = getHistoryManager();

			if (sessionId) {
				const entries = await historyManager.getEntries(sessionId);
				entries.sort((a, b) => b.timestamp - a.timestamp);
				return entries;
			}

			if (projectPath) {
				return historyManager.getEntriesByProjectPath(projectPath);
			}

			return historyManager.getAllEntries();
		},
	});
}
