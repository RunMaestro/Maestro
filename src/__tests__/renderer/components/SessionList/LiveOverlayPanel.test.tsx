/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { LiveOverlayPanel } from '../../../../renderer/components/SessionList/LiveOverlayPanel';
import { useLiveOverlay } from '../../../../renderer/hooks/remote/useLiveOverlay';
import type { NamedTunnelSummary } from '../../../../shared/liveMode';

let webDesktopMode = false;

vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => webDesktopMode,
}));

type PanelProps = Parameters<typeof LiveOverlayPanel>[0];

function renderPanel(overrides: Partial<PanelProps> = {}) {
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
				namedTunnel={null}
				saveNamedTunnel={vi.fn().mockResolvedValue(null)}
				{...overrides}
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

	describe('your own domain (named tunnel)', () => {
		const NAMED: NamedTunnelSummary = {
			hostname: 'maestro.example.com',
			kind: 'token',
			name: null,
			service: 'http://127.0.0.1:3456',
		};

		it('saves the hostname and token the user enters, then closes the form', async () => {
			const saveNamedTunnel = vi.fn().mockResolvedValue(null);
			renderPanel({ saveNamedTunnel });
			expect(
				screen.getByText(/The remote URL still changes unless you use your own domain/)
			).toBeInTheDocument();

			fireEvent.click(screen.getByRole('button', { name: 'Use your own domain' }));
			fireEvent.change(screen.getByLabelText('Public hostname'), {
				target: { value: 'maestro.example.com' },
			});
			fireEvent.change(screen.getByLabelText('Tunnel token or tunnel name'), {
				target: { value: 'maestro' },
			});
			await act(async () => {
				fireEvent.click(screen.getByRole('button', { name: 'Save' }));
			});

			expect(saveNamedTunnel).toHaveBeenCalledWith({
				hostname: 'maestro.example.com',
				tunnel: 'maestro',
			});
			expect(screen.queryByLabelText('Public hostname')).not.toBeInTheDocument();
		});

		it('keeps the form open and shows the error when the save is refused', async () => {
			renderPanel({ saveNamedTunnel: vi.fn().mockResolvedValue('Enter the public hostname') });

			fireEvent.click(screen.getByRole('button', { name: 'Use your own domain' }));
			fireEvent.change(screen.getByLabelText('Public hostname'), { target: { value: 'nope' } });
			fireEvent.change(screen.getByLabelText('Tunnel token or tunnel name'), {
				target: { value: 'maestro' },
			});
			await act(async () => {
				fireEvent.click(screen.getByRole('button', { name: 'Save' }));
			});

			expect(screen.getByText('Enter the public hostname')).toBeInTheDocument();
			expect(screen.getByLabelText('Public hostname')).toBeInTheDocument();
		});

		it('shows the saved hostname and service, and warns without a Persistent Web Link', () => {
			const { unmount } = renderPanel({ namedTunnel: NAMED, persistentWebLink: true });
			expect(screen.getByText('maestro.example.com')).toBeInTheDocument();
			expect(screen.getByText('http://127.0.0.1:3456')).toBeInTheDocument();
			expect(
				screen.getByText('Same local and remote URL after restarts and updates.')
			).toBeInTheDocument();
			expect(screen.queryByText(/Turn on Persistent Web Link/)).not.toBeInTheDocument();
			unmount();

			renderPanel({ namedTunnel: NAMED, persistentWebLink: false });
			expect(screen.getByText(/Turn on Persistent Web Link below/)).toBeInTheDocument();
		});

		it('Remove goes back to a quick tunnel', async () => {
			const saveNamedTunnel = vi.fn().mockResolvedValue(null);
			renderPanel({ namedTunnel: NAMED, saveNamedTunnel });
			await act(async () => {
				fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
			});
			expect(saveNamedTunnel).toHaveBeenCalledWith(null);
		});

		it('is hidden while cloudflared is not installed', () => {
			renderPanel({ cloudflaredInstalled: false });
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();
		});
	});
});

describe('useLiveOverlay named tunnel', () => {
	const SUMMARY: NamedTunnelSummary = {
		hostname: 'maestro.example.com',
		kind: 'name',
		name: 'maestro',
		service: 'http://127.0.0.1:8080',
	};
	let emit: ((state: unknown) => void) | null = null;
	const setNamedTunnel = vi.fn();
	const getNamedTunnel = vi.fn();
	const getStatus = vi.fn();

	beforeEach(() => {
		emit = null;
		setNamedTunnel.mockReset();
		getNamedTunnel.mockReset().mockResolvedValue(SUMMARY);
		getStatus.mockReset().mockResolvedValue({ isRunning: false, url: null, error: null });
		(window as unknown as { maestro: unknown }).maestro = {
			live: {
				onStateChanged: vi.fn((handler: (state: unknown) => void) => {
					emit = handler;
					return vi.fn();
				}),
			},
			tunnel: {
				getStatus,
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				getNamedTunnel,
				setNamedTunnel,
			},
		};
	});

	it('reads the saved tunnel only once the panel opens', async () => {
		const { result } = renderHook(() => useLiveOverlay(true));
		expect(getNamedTunnel).not.toHaveBeenCalled();

		await act(async () => {
			result.current.setLiveOverlayOpen(true);
		});

		expect(getNamedTunnel).toHaveBeenCalled();
		expect(result.current.namedTunnel).toEqual(SUMMARY);
	});

	it('follows the setting main pushes, and keeps it when a push omits it', () => {
		const { result } = renderHook(() => useLiveOverlay(true));
		const base = { live: true, url: 'http://x/tok', remoteControl: false, remoteControlUrl: null };

		act(() => emit!({ ...base, namedTunnel: SUMMARY }));
		expect(result.current.namedTunnel).toEqual(SUMMARY);

		act(() => emit!(base));
		expect(result.current.namedTunnel).toEqual(SUMMARY);

		act(() => emit!({ ...base, namedTunnel: null }));
		expect(result.current.namedTunnel).toBeNull();
	});

	it('save shows the restarted tunnel at its fixed address', async () => {
		setNamedTunnel.mockResolvedValue({
			success: true,
			namedTunnel: SUMMARY,
			tunnel: { success: true, url: 'https://maestro.example.com/tok' },
		});
		// Main restarted the tunnel, so the status poll that follows sees it running too.
		getStatus.mockResolvedValue({
			isRunning: true,
			url: 'https://maestro.example.com/tok',
			error: null,
		});
		const { result } = renderHook(() => useLiveOverlay(true));

		let error: string | null = 'unset';
		await act(async () => {
			error = await result.current.saveNamedTunnel({
				hostname: 'maestro.example.com',
				tunnel: 'maestro',
			});
		});

		expect(error).toBeNull();
		expect(result.current.namedTunnel).toEqual(SUMMARY);
		expect(result.current.tunnelStatus).toBe('connected');
		expect(result.current.tunnelUrl).toBe('https://maestro.example.com/tok');
	});

	it('save returns the refusal so the form can show it', async () => {
		setNamedTunnel.mockResolvedValue({
			success: false,
			error: 'Enter the public hostname',
			namedTunnel: null,
		});
		const { result } = renderHook(() => useLiveOverlay(true));

		let error: string | null = null;
		await act(async () => {
			error = await result.current.saveNamedTunnel({ hostname: 'nope', tunnel: 'maestro' });
		});

		expect(error).toBe('Enter the public hostname');
		expect(result.current.tunnelStatus).toBe('off');
	});
});
