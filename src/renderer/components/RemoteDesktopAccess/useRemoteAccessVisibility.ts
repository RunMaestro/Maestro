import { useEffect } from 'react';
import { useModalStore } from '../../stores/modalStore';
import { isWebDesktop } from '../../utils/runtimeContext';

/**
 * Follow main's requests to show or dismiss the Remote Desktop Access modal: a
 * code is ready to read out, or the server that ran the access stopped. It must
 * run while the modal is closed, so mount it beside the modal, not inside.
 */
export function useRemoteAccessVisibility(): void {
	useEffect(() => {
		if (isWebDesktop()) return;
		return window.maestro.remoteAccess?.onVisibility((visible) => {
			const { openModal, closeModal } = useModalStore.getState();
			if (visible) openModal('remoteDesktopAccess');
			else closeModal('remoteDesktopAccess');
		});
	}, []);
}
