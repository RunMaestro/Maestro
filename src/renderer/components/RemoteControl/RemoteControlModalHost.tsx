import type { ComponentProps } from 'react';
import type { UseLiveModeReturn } from '../../hooks/remote/useLiveMode';
import { useLiveOverlay } from '../../hooks/remote/useLiveOverlay';
import { selectModalOpen, useModalStore } from '../../stores/modalStore';
import type { Theme } from '../../types';
import { isWebDesktop } from '../../utils/runtimeContext';
import { createRetryableLazy, LazyBoundary } from '../LazyBoundary';

const RemoteControlModal = createRetryableLazy(async () => ({
	default: (await import('./RemoteControlModal')).RemoteControlModal,
}));

interface RemoteControlModalHostProps extends UseLiveModeReturn {
	theme: Theme;
	errorFallback: ComponentProps<typeof LazyBoundary>['errorFallback'];
}

/**
 * Mounted for the life of the window, so a tunnel that is still starting keeps
 * its state when the user closes the modal and opens it again.
 *
 * Never in a browser: switching the web interface off there would cut the
 * connection the user is on.
 */
export function RemoteControlModalHost({
	theme,
	errorFallback,
	...live
}: RemoteControlModalHostProps) {
	const open = useModalStore(selectModalOpen('remoteControl')) && !isWebDesktop();
	const closeModal = useModalStore((s) => s.closeModal);
	const connection = useLiveOverlay(live.isLiveMode, open);

	return (
		<LazyBoundary errorFallback={open ? errorFallback : null}>
			{open && (
				<RemoteControlModal
					{...live}
					theme={theme}
					connection={connection}
					onClose={() => closeModal('remoteControl')}
				/>
			)}
		</LazyBoundary>
	);
}
