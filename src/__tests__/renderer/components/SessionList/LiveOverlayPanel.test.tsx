/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { LiveOverlayPanel } from '../../../../renderer/components/SessionList/LiveOverlayPanel';

let webDesktopMode = false;

vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => webDesktopMode,
}));

function renderPanel() {
	return render(
		<div>
			<LiveOverlayPanel
				theme={mockTheme}
				webInterfaceUrl="http://192.168.1.10:54321/token"
				tunnelStatus="disconnected"
				tunnelUrl={null}
				tunnelError={null}
				cloudflaredInstalled={true}
				activeUrlTab="local"
				setActiveUrlTab={vi.fn()}
				copyFlash={null}
				setCopyFlash={vi.fn()}
				handleTunnelToggle={vi.fn()}
				persistentWebLink={false}
				setPersistentWebLink={vi.fn().mockResolvedValue(undefined)}
				webInterfaceUseCustomPort={false}
				webInterfaceCustomPort={8080}
				setWebInterfaceUseCustomPort={vi.fn()}
				setWebInterfaceCustomPort={vi.fn()}
				isLiveMode={true}
				toggleGlobalLive={vi.fn().mockResolvedValue(undefined)}
				setLiveOverlayOpen={vi.fn()}
				restartWebServer={vi.fn().mockResolvedValue(null)}
				restartTunnel={vi.fn().mockResolvedValue(undefined)}
			/>
		</div>
	);
}

describe('LiveOverlayPanel', () => {
	const openLitePairing = vi.fn<() => Promise<void>>();

	beforeEach(() => {
		webDesktopMode = false;
		openLitePairing.mockReset().mockResolvedValue(undefined);
		(
			window as unknown as { maestro: { webserver: { openLitePairing: typeof openLitePairing } } }
		).maestro = {
			webserver: { openLitePairing },
		};
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('invokes openLitePairing, disables while pending, and surfaces errors', async () => {
		let rejectPairing!: (error: Error) => void;
		openLitePairing.mockImplementationOnce(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectPairing = reject;
				})
		);

		renderPanel();

		const pairBtn = screen.getByRole('button', {
			name: 'Pair for Remote Desktop Access',
		}) as HTMLButtonElement;
		fireEvent.click(pairBtn);

		expect(openLitePairing).toHaveBeenCalledTimes(1);
		expect(pairBtn.disabled).toBe(true);

		rejectPairing(new Error('Existing Maestro server is not running'));

		await waitFor(
			() => {
				expect(screen.getByRole('alert').textContent).toBe(
					'Existing Maestro server is not running'
				);
				expect(pairBtn.disabled).toBe(false);
			},
			{ interval: 5 }
		);
	});

	it('hides the Remote Desktop Access section in web-desktop mode', () => {
		webDesktopMode = true;
		renderPanel();

		expect(screen.queryByRole('button', { name: 'Pair for Remote Desktop Access' })).toBeNull();
		expect(screen.queryByText('Remote Desktop Access')).toBeNull();
	});
});
