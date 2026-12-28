import { ipcRenderer } from 'electron';
import { subscribeIpc } from '../ipc-helpers';
import type {
	AchievementCardCommandRequest,
	AchievementCardCommandResult,
} from '../../../shared/achievementCardCommands';

/**
 * `maestro-cli achievement-card`, answered by the renderer: only it has the
 * canvas the share card is drawn on.
 */
export function createAchievementCardRemoteApi() {
	return {
		onRemoteAchievementCardCommand: (
			callback: (request: AchievementCardCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:achievementCardCommand', callback),

		sendRemoteAchievementCardCommandResponse: (
			responseChannel: string,
			result: AchievementCardCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
