import { ipcRenderer } from 'electron';
import { subscribeIpc } from '../ipc-helpers';

export function createCueRemoteApi() {
	return {
		/** Listen for remote trigger Cue subscription requests (from web/CLI clients) */
		onRemoteTriggerCueSubscription: (
			callback: (
				subscriptionName: string,
				prompt: string | undefined,
				responseChannel: string,
				sourceAgentId: string | undefined
			) => void
		): (() => void) =>
			subscribeIpc<Parameters<typeof callback>>(
				'remote:triggerCueSubscription',
				(subscriptionName, prompt, responseChannel, sourceAgentId) => {
					try {
						Promise.resolve(
							callback(subscriptionName, prompt, responseChannel, sourceAgentId)
						).catch((error) => {
							console.error('[Cue] Remote trigger callback failed:', error);
							ipcRenderer.send(responseChannel, false);
						});
					} catch (error) {
						console.error('[Cue] Remote trigger callback threw:', error);
						ipcRenderer.send(responseChannel, false);
					}
				}
			),

		/** Send response for remote trigger Cue subscription */
		sendRemoteTriggerCueSubscriptionResponse: (responseChannel: string, result: unknown): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
