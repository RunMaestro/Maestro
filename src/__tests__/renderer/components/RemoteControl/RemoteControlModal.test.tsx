/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { resetStore } from '../../../helpers/resetStores';
import { RemoteControlModal } from '../../../../renderer/components/RemoteControl/RemoteControlModal';
import { RemoteControlModalHost } from '../../../../renderer/components/RemoteControl/RemoteControlModalHost';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import {
	useLiveOverlay,
	type UseLiveOverlayReturn,
} from '../../../../renderer/hooks/remote/useLiveOverlay';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { NamedTunnelSummary } from '../../../../shared/liveMode';
import type { StableLinkSummary } from '../../../../shared/stableLink';

const { openUrl, webDesktop } = vi.hoisted(() => ({
	openUrl: vi.fn(),
	webDesktop: { value: false },
}));

vi.mock('../../../../renderer/utils/openUrl', () => ({ openUrl }));
vi.mock('../../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/utils/runtimeContext')>()),
	isWebDesktop: () => webDesktop.value,
}));

type ModalProps = Parameters<typeof RemoteControlModal>[0];

function renderModal(
	connection: Partial<UseLiveOverlayReturn> = {},
	overrides: Partial<Omit<ModalProps, 'connection'>> = {}
) {
	return render(
		<LayerStackProvider>
			<RemoteControlModal
				theme={mockTheme}
				onClose={vi.fn()}
				isLiveMode={true}
				webInterfaceUrl="http://192.168.1.10:54321/token"
				toggleGlobalLive={vi.fn().mockResolvedValue(undefined)}
				restartWebServer={vi.fn().mockResolvedValue(null)}
				{...overrides}
				connection={{
					cloudflaredInstalled: true,
					cloudflaredChecked: true,
					tunnelStatus: 'off',
					tunnelUrl: null,
					tunnelError: null,
					activeUrlTab: 'local',
					setActiveUrlTab: vi.fn(),
					handleTunnelToggle: vi.fn().mockResolvedValue(undefined),
					restartTunnel: vi.fn().mockResolvedValue(undefined),
					namedTunnel: null,
					saveNamedTunnel: vi.fn().mockResolvedValue(null),
					stableLink: null,
					changeStableLink: vi.fn().mockResolvedValue(null),
					https: null,
					changeHttps: vi.fn().mockResolvedValue(null),
					...connection,
				}}
			/>
		</LayerStackProvider>
	);
}

const shownUrl = () => screen.getByTestId('remote-control-url').textContent;
const button = (name: string | RegExp) => screen.getByRole('button', { name });

/** Picks an option of the Address dropdown. */
async function chooseAddress(name: string) {
	fireEvent.click(button('Remote address'));
	await act(async () => {
		fireEvent.click(screen.getByRole('option', { name }));
	});
}

const LINK: StableLinkSummary = {
	url: 'https://runmaestro.ai/r/slug#tok',
	slug: 'slug',
	blocker: null,
	lastPublish: null,
	addressPending: false,
};
const NAMED: NamedTunnelSummary = {
	hostname: 'maestro.example.com',
	kind: 'token',
	name: null,
	service: 'http://127.0.0.1:3456',
};

describe('RemoteControlModal', () => {
	beforeEach(() => {
		webDesktop.value = false;
		resetStore(useModalStore);
		resetStore(useSettingsStore);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('shows no address while the web interface is off, and turns it on', async () => {
		const toggleGlobalLive = vi.fn().mockResolvedValue(undefined);
		renderModal({}, { isLiveMode: false, webInterfaceUrl: null, toggleGlobalLive });

		expect(screen.queryByTestId('remote-control-url')).toBeNull();
		expect(screen.getByRole('switch', { name: 'Cloudflare Tunnel' })).toBeDisabled();
		const power = screen.getByRole('switch', { name: 'Web interface' });
		expect(power).toHaveAttribute('aria-checked', 'false');
		expect(power).toHaveTextContent('Off');
		expect(toggleGlobalLive).not.toHaveBeenCalled();

		await act(async () => {
			fireEvent.click(power);
		});
		expect(toggleGlobalLive).toHaveBeenCalledOnce();
	});

	it('asks before it disconnects everyone', async () => {
		const disconnectAll = vi.fn().mockResolvedValue({ success: true });
		(window.maestro.live as unknown as Record<string, unknown>).disconnectAll = disconnectAll;
		renderModal();
		fireEvent.click(button('Disconnect Everyone'));
		expect(disconnectAll).not.toHaveBeenCalled();

		const confirm = useModalStore.getState().getData('confirm');
		act(() => confirm!.onConfirm());
		await waitFor(() => expect(disconnectAll).toHaveBeenCalledOnce());
	});

	it('hands over to the Remote Desktop Access modal', () => {
		const onClose = vi.fn();
		renderModal({}, { onClose });
		fireEvent.click(button('Pair for Remote Desktop Access'));
		expect(useModalStore.getState().isOpen('remoteDesktopAccess')).toBe(true);
		expect(onClose).toHaveBeenCalledOnce();
	});

	it('restarts for a custom port only when the port changed', async () => {
		vi.useFakeTimers();
		try {
			const setWebInterfaceCustomPort = vi.fn();
			useSettingsStore.setState({
				webInterfaceUseCustomPort: true,
				webInterfaceCustomPort: 8080,
				setWebInterfaceCustomPort,
			});
			const restartWebServer = vi.fn().mockResolvedValue(null);
			const restartTunnel = vi.fn().mockResolvedValue(undefined);
			renderModal({ restartTunnel }, { restartWebServer });
			const field = screen.getByLabelText('Custom port number');

			fireEvent.blur(field);
			await act(async () => void (await vi.runAllTimersAsync()));
			expect(restartWebServer).not.toHaveBeenCalled();

			fireEvent.change(field, { target: { value: '80' } });
			fireEvent.blur(field);
			await act(async () => void (await vi.runAllTimersAsync()));
			expect(setWebInterfaceCustomPort).toHaveBeenCalledExactlyOnceWith(1024);
			expect(restartWebServer).toHaveBeenCalledOnce();
			expect(restartTunnel).toHaveBeenCalledOnce();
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
			renderModal();
			expect(screen.queryByRole('switch', { name: 'HTTPS' })).toBeNull();
		});

		it('shows the HTTPS address at the current network address once it is served', () => {
			renderModal({ https: HTTPS });
			expect(shownUrl()).toBe('https://192.168.1.10:8443/token');
		});

		it('keeps the HTTP address and shows the reason when the port is in use', () => {
			renderModal({
				https: { ...HTTPS, url: null, error: 'Port 8443 is in use. Choose another HTTPS port.' },
			});
			expect(shownUrl()).toBe('192.168.1.10:54321/token');
			expect(screen.getByRole('alert').textContent).toContain('Port 8443 is in use');
			expect(screen.queryByText('Copy certificate link')).toBeNull();
		});

		it('switches, and moves to a new port on Enter', async () => {
			const changeHttps = vi.fn().mockResolvedValue(null);
			renderModal({ https: HTTPS, changeHttps });

			const field = screen.getByLabelText('HTTPS port');
			field.focus();
			fireEvent.change(field, { target: { value: '9443' } });
			fireEvent.keyDown(field, { key: 'Enter' });
			await waitFor(() => expect(changeHttps).toHaveBeenCalledExactlyOnceWith({ port: 9443 }));

			const toggle = screen.getByRole('switch', { name: 'HTTPS' });
			await waitFor(() => expect(toggle).not.toBeDisabled());
			fireEvent.click(toggle);
			await waitFor(() => expect(changeHttps).toHaveBeenLastCalledWith({ enabled: false }));
		});
	});

	describe('the remote address', () => {
		const REMOTE = {
			activeUrlTab: 'remote' as const,
			tunnelStatus: 'connected' as const,
			tunnelUrl: 'https://abc.trycloudflare.com/tok',
		};

		it('cannot be picked until the tunnel is connected', () => {
			const { unmount } = renderModal();
			expect(screen.getByRole('radio', { name: 'Remote' })).toBeDisabled();
			unmount();

			renderModal(REMOTE);
			expect(screen.getByRole('radio', { name: 'Remote' })).not.toBeDisabled();
			expect(shownUrl()).toBe('abc.trycloudflare.com/tok');
		});

		// The old panel's large button opened the tunnel address of this run instead.
		it('is the stable link while it is on, and Open opens that link', () => {
			renderModal({ ...REMOTE, stableLink: LINK });
			expect(shownUrl()).toBe('runmaestro.ai/r/slug#tok');
			fireEvent.click(button('Open'));
			expect(openUrl).toHaveBeenCalledExactlyOnceWith(LINK.url);
		});

		it('is the named tunnel even while a stable link is saved', () => {
			renderModal({
				...REMOTE,
				tunnelUrl: 'https://maestro.example.com/tok',
				namedTunnel: NAMED,
				stableLink: LINK,
			});
			expect(shownUrl()).toBe('maestro.example.com/tok');
		});
	});

	describe('the Address picker', () => {
		it('turns the stable link on at once: a temporary address has nothing to lose', async () => {
			const changeStableLink = vi.fn().mockResolvedValue(null);
			renderModal({ changeStableLink });
			await chooseAddress('Stable Link');
			expect(changeStableLink).toHaveBeenCalledExactlyOnceWith('on');
		});

		it('asks before it gives up a stable link', async () => {
			const changeStableLink = vi.fn().mockResolvedValue(null);
			renderModal({ stableLink: LINK, changeStableLink });

			await chooseAddress('Temporary');
			expect(changeStableLink).not.toHaveBeenCalled();
			fireEvent.click(button('Cancel'));
			expect(button('Remote address')).toHaveTextContent('Stable Link');

			await chooseAddress('Temporary');
			await act(async () => {
				fireEvent.click(button('Switch Address'));
			});
			expect(changeStableLink).toHaveBeenCalledExactlyOnceWith('off');
		});

		it('asks before it forgets a domain, then moves to the stable link', async () => {
			const saveNamedTunnel = vi.fn().mockResolvedValue(null);
			const changeStableLink = vi.fn().mockResolvedValue(null);
			renderModal({ namedTunnel: NAMED, saveNamedTunnel, changeStableLink });

			await chooseAddress('Stable Link');
			expect(saveNamedTunnel).not.toHaveBeenCalled();
			await act(async () => {
				fireEvent.click(button('Switch Address'));
			});
			expect(saveNamedTunnel).toHaveBeenCalledExactlyOnceWith(null);
			expect(changeStableLink).toHaveBeenCalledExactlyOnceWith('on');
		});

		it('keeps the stable link when the domain could not be forgotten, and says why', async () => {
			const saveNamedTunnel = vi.fn().mockResolvedValue('The tunnel did not stop');
			const changeStableLink = vi.fn().mockResolvedValue(null);
			renderModal({ namedTunnel: NAMED, stableLink: LINK, saveNamedTunnel, changeStableLink });

			await chooseAddress('Temporary');
			await act(async () => {
				fireEvent.click(button('Switch Address'));
			});
			expect(screen.getByRole('alert')).toHaveTextContent('The tunnel did not stop');
			expect(changeStableLink).not.toHaveBeenCalled();
		});

		it('saves the hostname and token the user enters, then closes the form', async () => {
			const saveNamedTunnel = vi.fn().mockResolvedValue(null);
			renderModal({ saveNamedTunnel });
			await chooseAddress('Your Domain');
			fireEvent.change(screen.getByLabelText('Public hostname'), {
				target: { value: 'maestro.example.com' },
			});
			fireEvent.change(screen.getByLabelText('Tunnel token or tunnel name'), {
				target: { value: 'maestro' },
			});
			await act(async () => {
				fireEvent.click(button('Save'));
			});

			expect(saveNamedTunnel).toHaveBeenCalledExactlyOnceWith({
				hostname: 'maestro.example.com',
				tunnel: 'maestro',
			});
			expect(screen.queryByLabelText('Public hostname')).toBeNull();
		});

		it('keeps a refused form open with the reason, and starts a reopened one empty', async () => {
			renderModal({ saveNamedTunnel: vi.fn().mockResolvedValue('Enter the public hostname') });
			await chooseAddress('Your Domain');
			fireEvent.change(screen.getByLabelText('Public hostname'), { target: { value: 'nope' } });
			fireEvent.change(screen.getByLabelText('Tunnel token or tunnel name'), {
				target: { value: 'maestro' },
			});
			await act(async () => {
				fireEvent.click(button('Save'));
			});
			expect(screen.getByRole('alert')).toHaveTextContent('Enter the public hostname');

			fireEvent.click(button('Cancel'));
			expect(button('Remote address')).toHaveTextContent('Temporary');
			await chooseAddress('Your Domain');
			expect(screen.getByLabelText('Public hostname')).toHaveValue('');
			expect(screen.queryByRole('alert')).toBeNull();
		});

		it('Edit opens the form filled from the saved tunnel', () => {
			renderModal({ namedTunnel: { ...NAMED, kind: 'name', name: 'maestro', service: null } });
			fireEvent.click(button('Edit'));
			expect(screen.getByLabelText('Public hostname')).toHaveValue('maestro.example.com');
			expect(screen.getByLabelText('Tunnel token or tunnel name')).toHaveValue('maestro');
		});

		it('shows the service to enter at Cloudflare, and warns without a Persistent Web Link', () => {
			useSettingsStore.setState({ persistentWebLink: true });
			const { unmount } = renderModal({ namedTunnel: NAMED });
			expect(screen.getByText('http://127.0.0.1:3456')).toBeInTheDocument();
			expect(screen.queryByText(/Turn on Persistent Web Link/)).toBeNull();
			unmount();

			useSettingsStore.setState({ persistentWebLink: false });
			renderModal({ namedTunnel: NAMED });
			expect(screen.getByText(/Turn on Persistent Web Link below/)).toBeInTheDocument();
		});

		it('can still forget a stable link that a domain replaced', async () => {
			const changeStableLink = vi.fn().mockResolvedValue(null);
			renderModal({ namedTunnel: NAMED, stableLink: LINK, changeStableLink });
			await act(async () => {
				fireEvent.click(button('Forget It'));
			});
			expect(changeStableLink).toHaveBeenCalledExactlyOnceWith('off');
		});

		it('is hidden while cloudflared is not installed', () => {
			renderModal({ cloudflaredInstalled: false });
			expect(screen.queryByRole('button', { name: 'Remote address' })).toBeNull();
			expect(screen.getByText('brew install cloudflared')).toBeInTheDocument();
		});
	});

	describe('Persistent Web Link', () => {
		it('is locked on by the stable link', () => {
			const setPersistentWebLink = vi.fn().mockResolvedValue(undefined);
			useSettingsStore.setState({ persistentWebLink: true, setPersistentWebLink });
			renderModal({ stableLink: LINK });

			const persist = screen.getByRole('switch', { name: 'Persistent Web Link' });
			expect(screen.getByText('Stable Link requires Persistent Web Link.')).toBeInTheDocument();
			expect(persist).toBeDisabled();
			fireEvent.click(persist);
			expect(setPersistentWebLink).not.toHaveBeenCalled();
		});

		it('stays usable while a stable link was left without it', async () => {
			const setPersistentWebLink = vi.fn().mockResolvedValue(undefined);
			useSettingsStore.setState({ persistentWebLink: false, setPersistentWebLink });
			renderModal({ stableLink: { ...LINK, blocker: 'persistent-link-off' } });

			await act(async () => {
				fireEvent.click(screen.getByRole('switch', { name: 'Persistent Web Link' }));
			});
			expect(setPersistentWebLink).toHaveBeenCalledExactlyOnceWith(true);
		});
	});
});

describe('RemoteControlModalHost', () => {
	it('never draws the modal in a browser, which would cut itself off', () => {
		webDesktop.value = true;
		useModalStore.getState().openModal('remoteControl');
		const { container } = render(
			<LayerStackProvider>
				<RemoteControlModalHost
					theme={mockTheme}
					errorFallback={null}
					isLiveMode={false}
					webInterfaceUrl={null}
					toggleGlobalLive={vi.fn().mockResolvedValue(undefined)}
					restartWebServer={vi.fn().mockResolvedValue(null)}
				/>
			</LayerStackProvider>
		);
		expect(container).toBeEmptyDOMElement();
		webDesktop.value = false;
		resetStore(useModalStore);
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

	it('reads the saved tunnel only once the modal opens', async () => {
		const { result, rerender } = renderHook(({ open }) => useLiveOverlay(true, open), {
			initialProps: { open: false },
		});
		expect(getNamedTunnel).not.toHaveBeenCalled();

		await act(async () => rerender({ open: true }));

		expect(getNamedTunnel).toHaveBeenCalled();
		expect(result.current.namedTunnel).toEqual(SUMMARY);
	});

	it('follows the setting main pushes, and keeps it when a push omits it', () => {
		const { result } = renderHook(() => useLiveOverlay(true, false));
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
		const { result } = renderHook(() => useLiveOverlay(true, false));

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
		const { result } = renderHook(() => useLiveOverlay(true, false));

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

	it('reads the stable link when the modal opens', async () => {
		const { result, rerender } = renderHook(({ open }) => useLiveOverlay(true, open), {
			initialProps: { open: false },
		});
		expect(getStableLink).not.toHaveBeenCalled();

		await act(async () => rerender({ open: true }));

		expect(result.current.stableLink).toEqual(LINK);
	});

	it('follows the stable link main pushes, and keeps it when a push omits it', () => {
		const { result } = renderHook(() => useLiveOverlay(true, false));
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
		const { result } = renderHook(() => useLiveOverlay(true, false));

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
