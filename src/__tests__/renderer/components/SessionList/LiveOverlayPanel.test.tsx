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

	it('groups toggles cleanly, fuses Open in Browser with QR, and renders a compact secondary Remote Desktop Access row before Turn Off Web Interface', () => {
		const { container } = renderPanel();

		const remoteToggle = screen.getByRole('switch', { name: 'Remote Control' });
		const persistToggle = screen.getByRole('switch', { name: 'Persistent Web Link' });
		const customPortToggle = screen.getByRole('switch', { name: 'Custom Port' });
		expect(remoteToggle.closest('.border-b')).toBe(persistToggle.closest('.border-b'));
		expect(persistToggle.closest('.border-b')).toBe(customPortToggle.closest('.border-b'));

		const qrSvg = container.querySelector('svg[width="220"]') ?? container.querySelector('svg');
		const openInBrowserBtn = screen.getByText('Open in Browser').closest('button')!;
		const pairBtn = screen.getByRole('button', { name: 'Remote Desktop Access' });
		const turnOffBtn = screen.getByRole('button', { name: 'Turn Off Web Interface' });

		// Open in Browser lives inside the same section as the QR code.
		expect(qrSvg?.closest('.border-b')).toBe(openInBrowserBtn.closest('.border-b'));
		expect(openInBrowserBtn.closest('.border-b')).not.toBe(pairBtn.closest('.border-b'));

		expect(
			Boolean(openInBrowserBtn.compareDocumentPosition(pairBtn) & Node.DOCUMENT_POSITION_FOLLOWING)
		).toBe(true);
		expect(
			Boolean(pairBtn.compareDocumentPosition(turnOffBtn) & Node.DOCUMENT_POSITION_FOLLOWING)
		).toBe(true);

		expect(screen.getByText('Remote Desktop Access')).toBeTruthy();
		expect(screen.getByText('Let another Maestro control this computer')).toBeTruthy();
		expect(pairBtn.textContent).toBe('Pair');

		// Secondary button styling: uses bgActivity/border/textMain, not solid accent fill.
		const normalizeColor = (hex: string) => {
			const probe = document.createElement('span');
			probe.style.color = hex;
			return probe.style.color;
		};
		expect(pairBtn.style.backgroundColor).toBe(normalizeColor(mockTheme.colors.bgActivity));
		expect(pairBtn.style.backgroundColor).not.toBe(normalizeColor(mockTheme.colors.accent));
		expect(pairBtn.style.borderColor).toBe(normalizeColor(mockTheme.colors.border));
		expect(pairBtn.style.color).toBe(normalizeColor(mockTheme.colors.textMain));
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
			name: 'Remote Desktop Access',
		}) as HTMLButtonElement;
		fireEvent.click(pairBtn);

		expect(openLitePairing).toHaveBeenCalledTimes(1);
		expect(pairBtn.disabled).toBe(true);

		rejectPairing(new Error('Existing Maestro server is not running'));

		await waitFor(() => {
			expect(screen.getByRole('alert').textContent).toBe('Existing Maestro server is not running');
			expect(pairBtn.disabled).toBe(false);
		});
	});

	it('hides the Remote Desktop Access section in web-desktop mode', () => {
		webDesktopMode = true;
		renderPanel();

		expect(screen.queryByRole('button', { name: 'Remote Desktop Access' })).toBeNull();
		expect(screen.queryByText('Remote Desktop Access')).toBeNull();
	});
});
