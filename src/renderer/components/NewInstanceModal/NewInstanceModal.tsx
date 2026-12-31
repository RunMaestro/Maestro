import React, { useMemo } from 'react';
import { useModalStore, selectModalData } from '../../stores/modalStore';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { FullNewInstanceModal } from './FullNewInstanceModal';
import { QuickNewInstanceModal } from './QuickNewInstanceModal';
import type { NewInstanceModalProps } from './types';

export function NewInstanceModal(props: NewInstanceModalProps) {
	const modalData = useModalStore(selectModalData('newInstance'));
	const mirrorPeers = usePeerMirrorStore((s) => s.peers);
	const mirrorOrder = usePeerMirrorStore((s) => s.order);
	const hasConnectedStations = useMemo(
		() => mirrorOrder.some((id) => mirrorPeers[id]?.connection === 'connected'),
		[mirrorOrder, mirrorPeers]
	);

	const useFullModal =
		Boolean(props.sourceSession) ||
		Boolean(props.targetStationRemoteId) ||
		Boolean(props.defaultShowAdvanced) ||
		Boolean(modalData?.targetStationRemoteId) ||
		modalData?.presetSource === 'host' ||
		hasConnectedStations;

	if (useFullModal) {
		return <FullNewInstanceModal {...props} />;
	}

	return <QuickNewInstanceModal {...props} />;
}
