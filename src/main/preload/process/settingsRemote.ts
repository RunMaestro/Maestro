import { ipcRenderer } from 'electron';
import { subscribeIpc } from '../ipc-helpers';

export function createSettingsRemoteApi() {
	return {
		/** Subscribe to remote set setting from web interface */
		onRemoteSetSetting: (
			callback: (key: string, value: unknown, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:setSetting', callback),

		/** Send response for remote set setting */
		sendRemoteSetSettingResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},
	};
}
