/**
 * This window running beside a headless host on this computer (`src/shared/hostAttach.ts`).
 *
 * The one agents live on is the host. An agent made in the window's own profile would drop out of
 * sight the moment the window takes the host over, so every way to make one goes to the host.
 */

import { LOCAL_HOST_STATION_ID } from '../../shared/hostAttach';
import { useModalStore } from '../stores/modalStore';
import { notifyToast } from '../stores/notificationStore';
import { ipcErrorMessage } from '../../shared/serializeError';
import { performDeferredRestart } from './autoUpdate';
import { useFederationStationStore, type StationLink } from './federationStations';

const isAttached = ({ links }: { links: readonly StationLink[] }): boolean =>
	links.some((link) => link.linked && link.remoteId === LOCAL_HOST_STATION_ID);

export const isAttachedToHost = (): boolean => isAttached(useFederationStationStore.getState());

export const useAttachedToHost = (): boolean => useFederationStationStore(isAttached);

/** Open New Agent for the host on this computer. */
export function openNewAgentOnHost(): void {
	useModalStore.getState().openModal('newInstance', {
		duplicatingSessionId: null,
		targetStationRemoteId: LOCAL_HOST_STATION_ID,
	});
}

/**
 * Refuse to make an agent in this window's own profile. True when it was refused, and the person
 * was told where to make it instead.
 */
export function refuseAgentOutsideHost(): boolean {
	if (!isAttachedToHost()) return false;
	notifyToast({
		color: 'orange',
		title: 'Not available beside the background host',
		message: 'Use New Agent to make one on the host, or take over from it first.',
		showWhenToastsOff: true,
	});
	return true;
}

export const TAKE_OVER_FROM_HOST_LABEL = 'Take Over From Background Host';

/**
 * Restart as the full desktop, which asks the host for its data directory. Never waits for idle:
 * nothing here runs a turn, and with work in progress the host's own hand-over window asks first.
 */
export function requestTakeOverFromHost(): void {
	useModalStore.getState().openModal('confirm', {
		title: TAKE_OVER_FROM_HOST_LABEL,
		message:
			'Maestro restarts and opens these agents itself. If the host is still working, you choose whether to wait for it. Terminals open in this window close.',
		destructive: false,
		onConfirm: () => void takeOverFromHost(),
	});
}

async function takeOverFromHost(): Promise<void> {
	let message: string;
	try {
		const result = await performDeferredRestart(
			'relaunch',
			{ action: 'restart', resumeSessionIds: [] },
			{ force: true }
		);
		if (result.ok || result.stage === 'cancelled') return;
		message =
			'message' in result && result.message
				? result.message
				: 'Maestro could not restart. Quit it and open it again to take over.';
	} catch (error) {
		message = ipcErrorMessage(error);
	}
	notifyToast({
		color: 'red',
		title: 'Could not take over from the host',
		message,
		showWhenToastsOff: true,
	});
}
