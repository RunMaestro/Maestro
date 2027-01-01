/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { LiveOverlayPanel } from '../../../../renderer/components/SessionList/LiveOverlayPanel';
import { useLiveOverlay } from '../../../../renderer/hooks/remote/useLiveOverlay';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import type { NamedTunnelSummary } from '../../../../shared/liveMode';
import type { StableLinkSummary } from '../../../../shared/stableLink';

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
				stableLink={null}
				changeStableLink={vi.fn().mockResolvedValue(null)}
				https={null}
				changeHttps={vi.fn().mockResolvedValue(null)}
				{...overrides}
			/>
		</div>
	);
}

describe('LiveOverlayPanel', () => {
	beforeEach(() => {
		webDesktopMode = false;
		useModalStore.getState().closeModal('remoteDesktopAccess');
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('asks before it disconnects everyone, and is not offered to a browser', async () => {
		const disconnectAll = vi.fn().mockResolvedValue({ success: true });
		(window.maestro.live as unknown as Record<string, unknown>).disconnectAll = disconnectAll;
		const { unmount } = renderPanel();
		fireEvent.click(screen.getByRole('button', { name: 'Disconnect Everyone' }));
		expect(disconnectAll).not.toHaveBeenCalled();

		const confirm = useModalStore.getState().getData('confirm');
		act(() => confirm!.onConfirm());
		await waitFor(() => expect(disconnectAll).toHaveBeenCalledOnce());
		useModalStore.getState().closeModal('confirm');
		unmount();

		webDesktopMode = true;
		renderPanel();
		expect(screen.queryByRole('button', { name: 'Disconnect Everyone' })).toBeNull();
	});

	it('opens the Remote Desktop Access modal and closes itself', () => {
		const setLiveOverlayOpen = vi.fn();
		renderPanel({ setLiveOverlayOpen });
		fireEvent.click(screen.getByRole('button', { name: 'Pair for Remote Desktop Access' }));
		expect(useModalStore.getState().isOpen('remoteDesktopAccess')).toBe(true);
		expect(setLiveOverlayOpen).toHaveBeenCalledWith(false);
	});

	it('keeps Open in Browser and Turn Off adjacent, with Remote Desktop Access last', () => {
		renderPanel();

		const buttons = screen.getAllByRole('button');
		const openIdx = buttons.findIndex((b) => b.textContent === 'Open in Browser');
		const offIdx = buttons.findIndex((b) => b.textContent === 'Turn Off Web Interface');
		const pairIdx = buttons.indexOf(
			screen.getByRole('button', { name: 'Pair for Remote Desktop Access' })
		);

		expect(offIdx).toBe(openIdx + 1);
		expect(pairIdx).toBe(buttons.length - 1);
	});

	it('hides the Remote Desktop Access section in web-desktop mode', () => {
		webDesktopMode = true;
		renderPanel();

		expect(screen.queryByRole('button', { name: 'Pair for Remote Desktop Access' })).toBeNull();
		expect(screen.queryByText('Remote Desktop Access')).toBeNull();
	});

	it('restarts for a custom port only when the port changed', () => {
		vi.useFakeTimers();
		try {
			const setWebInterfaceCustomPort = vi.fn();
			const restartWebServer = vi.fn().mockResolvedValue(null);
			renderPanel({ webInterfaceUseCustomPort: true, setWebInterfaceCustomPort, restartWebServer });
			const field = screen.getByLabelText('Custom port number');

			fireEvent.blur(field);
			act(() => void vi.runAllTimers());
			expect(restartWebServer).not.toHaveBeenCalled();

			fireEvent.change(field, { target: { value: '80' } });
			fireEvent.blur(field);
			act(() => void vi.runAllTimers());
			expect(setWebInterfaceCustomPort).toHaveBeenCalledExactlyOnceWith(1024);
			expect(restartWebServer).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	describe('HTTPS', () => {
		const HTTPS = {
			enabled: true,
			port: 8443,
			url: 'https://192.168.1.99:8443/token',
			fingerprint: 'AA:BB',
			certificatePath: '/data/cert.pem',
		};

		it('is hidden until main has answered', () => {
			renderPanel();
			expect(screen.queryByRole('switch', { name: 'HTTPS' })).toBeNull();
		});

		it('shows the HTTPS address at the current network address once it is served', () => {
			renderPanel({ https: HTTPS });
			expect(screen.getByText('https://192.168.1.10:8443/token')).toBeTruthy();
		});

		it('keeps the HTTP address and shows the reason when the port is in use', () => {
			renderPanel({
				https: { ...HTTPS, url: null, error: 'Port 8443 is in use. Choose another HTTPS port.' },
			});
			expect(screen.getByText('192.168.1.10:54321/token')).toBeTruthy();
			expect(screen.getByRole('alert').textContent).toContain('Port 8443 is in use');
			expect(screen.queryByText('Copy certificate link')).toBeNull();
		});

		it('switches, and moves to a new port on Enter', async () => {
			const changeHttps = vi.fn().mockResolvedValue(null);
			renderPanel({ https: HTTPS, changeHttps });

			const field = screen.getByLabelText('HTTPS port');
			field.focus();
			fireEvent.change(field, { target: { value: '9443' } });
			fireEvent.keyDown(field, { key: 'Enter' });
			await waitFor(() => expect(changeHttps).toHaveBeenCalledExactlyOnceWith({ port: 9443 }));

			const toggle = screen.getByRole('switch', { name: 'HTTPS' });
			await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
			fireEvent.click(toggle);
			await waitFor(() => expect(changeHttps).toHaveBeenLastCalledWith({ enabled: false }));
		});
	});

	describe('stable link', () => {
		const LINK: StableLinkSummary = {
			url: 'https://runmaestro.ai/r/slug#tok',
			slug: 'slug',
			blocker: null,
			lastPublish: null,
			addressPending: false,
		};
		const NAMED: NamedTunnelSummary = {
			hostname: 'maestro.example.com',
			kind: 'name',
			name: 'maestro',
			service: null,
		};

		it('offers the stable link, off, while Remote Control uses a quick tunnel', async () => {
			const changeStableLink = vi.fn().mockResolvedValue(null);
			renderPanel({ changeStableLink });

			const toggle = screen.getByRole('switch', { name: 'Stable Link' });
			expect(toggle.getAttribute('aria-checked')).toBe('false');
			await act(async () => {
				fireEvent.click(toggle);
			});
			expect(changeStableLink).toHaveBeenCalledWith('on');
		});

		it('is hidden when your own domain already gives a fixed address', () => {
			renderPanel({ namedTunnel: NAMED });
			expect(screen.queryByRole('switch', { name: 'Stable Link' })).toBeNull();
		});

		it('is the Remote URL while it is on, except over a named tunnel', () => {
			const remote = {
				activeUrlTab: 'remote' as const,
				tunnelStatus: 'connected' as const,
				tunnelUrl: 'https://abc.trycloudflare.com/tok',
				stableLink: LINK,
			};
			const { unmount } = renderPanel(remote);
			expect(screen.getByText('runmaestro.ai/r/slug#tok')).toBeTruthy();
			unmount();

			renderPanel({
				...remote,
				tunnelUrl: 'https://maestro.example.com/tok',
				namedTunnel: NAMED,
			});
			expect(screen.getByText('maestro.example.com/tok')).toBeTruthy();
		});

		it('sits below the Persistent Web Link, which it locks on', async () => {
			const setPersistentWebLink = vi.fn().mockResolvedValue(undefined);
			renderPanel({ stableLink: LINK, persistentWebLink: true, setPersistentWebLink });

			const persist = screen.getByRole('switch', { name: 'Persistent Web Link' });
			const stable = screen.getByRole('switch', { name: 'Stable Link' });
			expect(
				persist.compareDocumentPosition(stable) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
			expect(screen.getByText('Stable Link requires Persistent Web Link.')).toBeInTheDocument();
			expect(persist).toBeDisabled();
			expect(persist).toHaveAttribute('title', 'Stable Link requires Persistent Web Link');
			await act(async () => {
				fireEvent.click(persist);
			});
			expect(setPersistentWebLink).not.toHaveBeenCalled();
		});

		it('leaves the Persistent Web Link usable while it is off', () => {
			const setPersistentWebLink = vi.fn().mockResolvedValue(undefined);
			renderPanel({
				stableLink: { ...LINK, blocker: 'persistent-link-off' },
				persistentWebLink: false,
				setPersistentWebLink,
			});

			const persist = screen.getByRole('switch', { name: 'Persistent Web Link' });
			expect(persist).not.toBeDisabled();
			expect(screen.queryByText('Stable Link requires Persistent Web Link.')).toBeNull();
			fireEvent.click(persist);
			expect(setPersistentWebLink).toHaveBeenCalledWith(true);
		});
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
				screen.getByText(
					/The remote URL still changes unless you turn on Stable Link or use your own domain/
				)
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

		it('offers a fixed address inline at the end of the Remote Control description', () => {
			renderPanel();
			const link = screen.getByRole('button', { name: 'Use your own domain' });
			const description = screen.getByText(
				'Uses Cloudflare tunnel for access outside your network.'
			).parentElement;
			expect(description).toContainElement(link);
			expect(description?.textContent).toBe(
				'Uses Cloudflare tunnel for access outside your network. Use your own domain'
			);
			expect(screen.queryByText(/Quick tunnel/)).not.toBeInTheDocument();
			expect(screen.queryByText(/a new address every start/)).not.toBeInTheDocument();
		});

		it('opens the form under the row and hides the link while it is open', () => {
			renderPanel();
			fireEvent.click(screen.getByRole('button', { name: 'Use your own domain' }));

			expect(screen.getByLabelText('Public hostname')).toHaveValue('');
			expect(screen.getByLabelText('Tunnel token or tunnel name')).toHaveValue('');
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();

			fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
			expect(screen.queryByLabelText('Public hostname')).not.toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Use your own domain' })).toBeInTheDocument();
		});

		it('starts a reopened form empty, without the last error', async () => {
			const saveNamedTunnel = vi.fn().mockResolvedValue('Enter the public hostname');
			renderPanel({ saveNamedTunnel });

			fireEvent.click(screen.getByRole('button', { name: 'Use your own domain' }));
			fireEvent.change(screen.getByLabelText('Public hostname'), { target: { value: 'nope' } });
			fireEvent.change(screen.getByLabelText('Tunnel token or tunnel name'), {
				target: { value: 'maestro' },
			});
			await act(async () => {
				fireEvent.click(screen.getByRole('button', { name: 'Save' }));
			});
			fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
			fireEvent.click(screen.getByRole('button', { name: 'Use your own domain' }));

			expect(screen.getByLabelText('Public hostname')).toHaveValue('');
			expect(screen.queryByText('Enter the public hostname')).not.toBeInTheDocument();
		});

		it('hides the link when a named tunnel is saved, or until cloudflared is known to be installed', () => {
			const { unmount } = renderPanel({ namedTunnel: NAMED });
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();
			unmount();

			renderPanel({ cloudflaredInstalled: null });
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();
		});

		it('Edit opens the form filled from the saved tunnel', () => {
			renderPanel({
				namedTunnel: {
					hostname: 'maestro.example.com',
					kind: 'name',
					name: 'maestro',
					service: null,
				},
			});
			fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
			expect(screen.getByLabelText('Public hostname')).toHaveValue('maestro.example.com');
			expect(screen.getByLabelText('Tunnel token or tunnel name')).toHaveValue('maestro');
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();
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

describe('useLiveOverlay stable link', () => {
	const originalMaestro = (window as any).maestro;
	const LINK = {
		url: 'https://runmaestro.ai/r/slug#tok',
		slug: 'slug',
		blocker: null,
		lastPublish: null,
		addressPending: false,
	};
	let emit: ((state: any) => void) | null = null;
	const getStableLink = vi.fn();
	const setStableLink = vi.fn();

	beforeEach(() => {
		emit = null;
		getStableLink.mockReset();
		setStableLink.mockReset();
		getStableLink.mockResolvedValue(LINK);
		(window as any).maestro = {
			...originalMaestro,
			live: {
				onStateChanged: vi.fn((handler: (state: any) => void) => {
					emit = handler;
					return vi.fn();
				}),
			},
			tunnel: {
				getStatus: vi.fn().mockResolvedValue({ isRunning: false, url: null, error: null }),
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				getNamedTunnel: vi.fn().mockResolvedValue(null),
				getStableLink,
				setStableLink,
			},
		};
	});

	afterEach(() => {
		(window as any).maestro = originalMaestro;
	});

	it('reads the stable link when the panel opens', async () => {
		const { result } = renderHook(() => useLiveOverlay(true));
		expect(getStableLink).not.toHaveBeenCalled();

		await act(async () => {
			result.current.setLiveOverlayOpen(true);
		});

		expect(result.current.stableLink).toEqual(LINK);
	});

	it('follows the stable link main pushes, and keeps it when a push omits it', () => {
		const { result } = renderHook(() => useLiveOverlay(true));
		const tunnel = { isRunning: false, url: null, error: null };

		act(() => emit!({ live: true, url: 'http://x/tok', tunnel, stableLink: LINK }));
		expect(result.current.stableLink).toEqual(LINK);

		act(() => emit!({ live: true, url: 'http://x/tok', tunnel }));
		expect(result.current.stableLink).toEqual(LINK);

		act(() => emit!({ live: true, url: 'http://x/tok', tunnel, stableLink: null }));
		expect(result.current.stableLink).toBeNull();
	});

	it('changeStableLink applies the result and returns any error', async () => {
		setStableLink.mockResolvedValueOnce({ success: true, stableLink: LINK });
		setStableLink.mockResolvedValueOnce({
			success: false,
			error: 'Could not reach runmaestro.ai',
			stableLink: LINK,
		});
		const { result } = renderHook(() => useLiveOverlay(true));

		let error: string | null = 'unset';
		await act(async () => {
			error = await result.current.changeStableLink('on');
		});
		expect(setStableLink).toHaveBeenCalledWith('on');
		expect(error).toBeNull();
		expect(result.current.stableLink).toEqual(LINK);

		await act(async () => {
			error = await result.current.changeStableLink('off');
		});
		expect(error).toBe('Could not reach runmaestro.ai');
	});
});
