import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { LiveOverlayPanel } from '../../../../renderer/components/SessionList/LiveOverlayPanel';
import type { Theme } from '../../../../renderer/types';
import type { StableLinkSummary } from '../../../../shared/stableLink';

import { mockTheme } from '../../../helpers/mockTheme';
// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('qrcode.react', () => ({
	QRCodeSVG: (props: any) => <div data-testid="qr-code" data-value={props.value} />,
}));

vi.mock('../../../../renderer/utils/clipboard', () => ({
	safeClipboardWrite: vi.fn(),
}));

// Mock window.maestro
(window as any).maestro = {
	shell: {
		openExternal: vi.fn(),
	},
	tunnel: {
		getStatus: vi.fn().mockResolvedValue({ isRunning: false, url: null, error: null }),
	},
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createDefaultProps(overrides: Partial<Parameters<typeof LiveOverlayPanel>[0]> = {}) {
	return {
		theme: mockTheme,
		webInterfaceUrl: 'http://192.168.1.10:3456',
		tunnelStatus: 'off' as const,
		tunnelUrl: null,
		tunnelError: null,
		cloudflaredInstalled: true,
		activeUrlTab: 'local' as const,
		setActiveUrlTab: vi.fn(),
		copyFlash: null,
		setCopyFlash: vi.fn(),
		handleTunnelToggle: vi.fn(),
		persistentWebLink: false,
		setPersistentWebLink: vi.fn(),
		webInterfaceUseCustomPort: false,
		webInterfaceCustomPort: 8080,
		setWebInterfaceUseCustomPort: vi.fn(),
		setWebInterfaceCustomPort: vi.fn(),
		isLiveMode: true,
		toggleGlobalLive: vi.fn(),
		setLiveOverlayOpen: vi.fn(),
		restartWebServer: vi.fn(),
		restartTunnel: vi.fn(),
		namedTunnel: null,
		saveNamedTunnel: vi.fn().mockResolvedValue(null),
		stableLink: null,
		changeStableLink: vi.fn().mockResolvedValue(null),
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('LiveOverlayPanel', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		(window as any).maestro.tunnel.getStatus.mockResolvedValue({
			isRunning: false,
			url: null,
			error: null,
		});
	});

	// -----------------------------------------------------------------------
	// Rendering
	// -----------------------------------------------------------------------
	describe('rendering', () => {
		it('renders the description text', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
			expect(screen.getByText(/Control your agents from your phone or tablet/)).toBeTruthy();
		});

		it('shows local network text when tunnel is not connected', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'off' })} />);
			expect(screen.getByText(/Scan the QR code on your local network/)).toBeTruthy();
		});

		it('shows remote tunnel text when tunnel is connected', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'connected' })} />);
			expect(screen.getByText(/Remote tunnel active/)).toBeTruthy();
		});

		it('renders QR code with local URL by default', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
			const qr = screen.getByTestId('qr-code');
			expect(qr.dataset.value).toBe('http://192.168.1.10:3456');
		});

		it('renders QR code with tunnel URL when on remote tab', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						activeUrlTab: 'remote',
						tunnelUrl: 'https://tunnel.example.com',
						tunnelStatus: 'connected',
					})}
				/>
			);
			const qr = screen.getByTestId('qr-code');
			expect(qr.dataset.value).toBe('https://tunnel.example.com');
		});

		it('displays URL without protocol prefix', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
			expect(screen.getByText('192.168.1.10:3456')).toBeTruthy();
		});
	});

	// -----------------------------------------------------------------------
	// Height budget
	// -----------------------------------------------------------------------
	describe('height budget', () => {
		const originalInnerHeight = window.innerHeight;

		afterEach(() => {
			Object.defineProperty(window, 'innerHeight', {
				configurable: true,
				value: originalInnerHeight,
			});
		});

		function renderUnderAnchor(anchorBottom: number) {
			const { container } = render(
				<div data-testid="anchor">
					<LiveOverlayPanel {...createDefaultProps()} />
				</div>
			);
			const anchor = screen.getByTestId('anchor');
			vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({
				top: anchorBottom - 20,
				bottom: anchorBottom,
				left: 40,
				right: 120,
				width: 80,
				height: 20,
				x: 40,
				y: anchorBottom - 20,
				toJSON: () => ({}),
			});
			return container.querySelector('[data-testid="anchor"] > div') as HTMLElement;
		}

		it('caps the panel to the space below where it lands and re-measures on resize', () => {
			Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 });
			const panel = renderUnderAnchor(100);

			// The mount measurement ran before the spy existed; a resize re-measures.
			act(() => {
				window.dispatchEvent(new Event('resize'));
			});
			expect(panel.style.top).toBe('100px');
			expect(panel.style.maxHeight).toBe('592px');

			Object.defineProperty(window, 'innerHeight', { configurable: true, value: 400 });
			act(() => {
				window.dispatchEvent(new Event('resize'));
			});
			expect(panel.style.maxHeight).toBe('292px');
		});

		it('lets the content scroll inside the capped panel', () => {
			const panel = renderUnderAnchor(100);
			const scroller = panel.firstElementChild as HTMLElement;
			expect(panel.className).toContain('flex-col');
			expect(scroller.className).toContain('min-h-0');
			expect(scroller.className).toContain('overflow-y-auto');
		});
	});

	// -----------------------------------------------------------------------
	// Remote Access
	// -----------------------------------------------------------------------
	describe('remote control', () => {
		it('renders Remote Control section', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
			expect(screen.getByText('Remote Control')).toBeTruthy();
		});

		it('shows Cloudflare tunnel description under Remote Control', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
			expect(
				screen.getByText(/Uses Cloudflare tunnel for access outside your network/)
			).toBeTruthy();
		});

		it('calls handleTunnelToggle when toggle button is clicked', () => {
			const handleTunnelToggle = vi.fn();
			render(<LiveOverlayPanel {...createDefaultProps({ handleTunnelToggle })} />);

			const toggleBtn = screen.getByTitle('Enable remote control');
			fireEvent.click(toggleBtn);
			expect(handleTunnelToggle).toHaveBeenCalledOnce();
		});

		it('disables toggle when cloudflared is not installed', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ cloudflaredInstalled: false })} />);
			const toggleBtn = screen.getByTitle('cloudflared not installed');
			expect(toggleBtn).toBeDisabled();
		});

		it('shows install instructions when cloudflared is not installed', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ cloudflaredInstalled: false })} />);
			expect(screen.getByText('Install cloudflared to enable')).toBeTruthy();
			expect(screen.getByText('brew install cloudflared')).toBeTruthy();
			expect(screen.getByText('Other platforms →')).toBeTruthy();
		});

		it('disables toggle when tunnel is starting', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'starting' })} />);
			const toggleBtn = screen.getByTitle('Starting tunnel…');
			expect(toggleBtn).toBeDisabled();
			expect(toggleBtn.getAttribute('aria-busy')).toBe('true');
		});

		it('shows loading spinner when tunnel is starting', () => {
			const { container } = render(
				<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'starting' })} />
			);
			expect(container.querySelector('.animate-spin')).toBeTruthy();
		});

		it('shows inline starting status with live region when tunnel is starting', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'starting' })} />);
			const status = screen.getByRole('status');
			expect(status.textContent).toMatch(/Starting tunnel/i);
			expect(status.getAttribute('aria-live')).toBe('polite');
		});

		it('displays tunnel error message', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						tunnelStatus: 'error',
						tunnelError: 'Connection refused',
					})}
				/>
			);
			expect(screen.getByText('Connection refused')).toBeTruthy();
		});

		it('shows disconnect title when tunnel is connected', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'connected' })} />);
			expect(screen.getByTitle('Disable remote control')).toBeTruthy();
		});

		it('keeps connected state when tunnel status confirms process is running', () => {
			(window as any).maestro.tunnel.getStatus.mockResolvedValue({
				isRunning: true,
				url: 'https://tunnel.example.com',
				error: null,
			});

			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						tunnelStatus: 'connected',
						tunnelUrl: 'https://tunnel.example.com',
					})}
				/>
			);

			expect(screen.getByText(/Remote tunnel active/)).toBeTruthy();
		});
	});

	// -----------------------------------------------------------------------
	// Persistent Web Link
	// -----------------------------------------------------------------------
	describe('your own domain (named tunnel)', () => {
		const NAMED = {
			hostname: 'maestro.example.com',
			kind: 'token' as const,
			name: null,
			service: 'http://127.0.0.1:3456',
		};

		it('offers a fixed address inline at the end of the Remote Control description', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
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
			expect(
				screen.getByText(
					/The remote URL still changes unless you turn on Stable Link or use your own domain/
				)
			).toBeInTheDocument();
		});

		it('opens the form under the row and hides the link while it is open', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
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
			render(<LiveOverlayPanel {...createDefaultProps({ saveNamedTunnel })} />);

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

		it('hides the link when a named tunnel is saved', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ namedTunnel: NAMED })} />);
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();
		});

		it('hides the link until cloudflared is known to be installed', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ cloudflaredInstalled: null })} />);
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();
		});

		it('Edit opens the form filled from the saved tunnel', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						namedTunnel: {
							hostname: 'maestro.example.com',
							kind: 'name',
							name: 'maestro',
							service: null,
						},
					})}
				/>
			);
			fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
			expect(screen.getByLabelText('Public hostname')).toHaveValue('maestro.example.com');
			expect(screen.getByLabelText('Tunnel token or tunnel name')).toHaveValue('maestro');
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();
		});

		it('saves the hostname and token the user enters', async () => {
			const saveNamedTunnel = vi.fn().mockResolvedValue(null);
			render(<LiveOverlayPanel {...createDefaultProps({ saveNamedTunnel })} />);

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
			const saveNamedTunnel = vi.fn().mockResolvedValue('Enter the public hostname');
			render(<LiveOverlayPanel {...createDefaultProps({ saveNamedTunnel })} />);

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

		it('shows the saved hostname and the service Cloudflare must point at', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({ namedTunnel: NAMED, persistentWebLink: true })}
				/>
			);
			expect(screen.getByText('maestro.example.com')).toBeInTheDocument();
			expect(screen.getByText('http://127.0.0.1:3456')).toBeInTheDocument();
			expect(
				screen.getByText('Same local and remote URL after restarts and updates.')
			).toBeInTheDocument();
			expect(screen.queryByText(/Turn on Persistent Web Link/)).not.toBeInTheDocument();
		});

		it('warns that the URL still changes without a Persistent Web Link', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({ namedTunnel: NAMED, persistentWebLink: false })}
				/>
			);
			expect(screen.getByText(/Turn on Persistent Web Link below/)).toBeInTheDocument();
		});

		it('Remove goes back to a quick tunnel', async () => {
			const saveNamedTunnel = vi.fn().mockResolvedValue(null);
			render(<LiveOverlayPanel {...createDefaultProps({ namedTunnel: NAMED, saveNamedTunnel })} />);
			await act(async () => {
				fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
			});
			expect(saveNamedTunnel).toHaveBeenCalledWith(null);
		});

		it('is hidden while cloudflared is not installed', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ cloudflaredInstalled: false })} />);
			expect(screen.queryByRole('button', { name: 'Use your own domain' })).not.toBeInTheDocument();
		});
	});

	describe('stable link', () => {
		it('offers the stable link, off, while Remote Control uses a quick tunnel', () => {
			const changeStableLink = vi.fn().mockResolvedValue(null);
			render(<LiveOverlayPanel {...createDefaultProps({ changeStableLink })} />);

			const toggle = screen.getByRole('switch', { name: 'Stable Link' });
			expect(toggle).toHaveAttribute('aria-checked', 'false');
			expect(screen.getByText(/never sees your access key/)).toBeInTheDocument();

			fireEvent.click(toggle);
			expect(changeStableLink).toHaveBeenCalledWith('on');
		});

		it('is hidden when your own domain already gives a fixed address', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						namedTunnel: {
							hostname: 'maestro.example.com',
							kind: 'name',
							name: 'maestro',
							service: null,
						},
					})}
				/>
			);
			expect(screen.queryByRole('switch', { name: 'Stable Link' })).not.toBeInTheDocument();
		});

		it('keeps the remote QR on the tunnel URL for a named tunnel, even with a stable link saved', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						activeUrlTab: 'remote',
						tunnelStatus: 'connected',
						tunnelUrl: 'https://maestro.example.com/tok',
						namedTunnel: {
							hostname: 'maestro.example.com',
							kind: 'name',
							name: 'maestro',
							service: null,
						},
						stableLink: {
							url: 'https://runmaestro.ai/r/slug#tok',
							slug: 'slug',
							blocker: 'named-tunnel',
							lastPublish: null,
							addressPending: false,
						},
					})}
				/>
			);
			expect(screen.getByTestId('qr-code')).toHaveAttribute(
				'data-value',
				'https://maestro.example.com/tok'
			);
		});
	});

	describe('persistent web link', () => {
		const LINK: StableLinkSummary = {
			url: 'https://runmaestro.ai/r/slug#tok',
			slug: 'slug',
			blocker: null,
			lastPublish: null,
			addressPending: false,
		};

		it('sits above the Stable Link, which locks it on', async () => {
			const setPersistentWebLink = vi.fn().mockResolvedValue(undefined);
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						stableLink: LINK,
						persistentWebLink: true,
						setPersistentWebLink,
					})}
				/>
			);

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

		it('stays usable with a stable link while it is off', () => {
			const setPersistentWebLink = vi.fn().mockResolvedValue(undefined);
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						stableLink: { ...LINK, blocker: 'persistent-link-off' },
						persistentWebLink: false,
						setPersistentWebLink,
					})}
				/>
			);

			const persist = screen.getByRole('switch', { name: 'Persistent Web Link' });
			expect(persist).not.toBeDisabled();
			expect(screen.queryByText('Stable Link requires Persistent Web Link.')).toBeNull();
			fireEvent.click(persist);
			expect(setPersistentWebLink).toHaveBeenCalledWith(true);
		});

		it('renders the toggle as a switch reflecting the current value', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ persistentWebLink: true })} />);
			const toggle = screen.getByRole('switch', { name: 'Persistent Web Link' });
			expect(toggle).toHaveAttribute('aria-checked', 'true');
			expect(toggle).toHaveAttribute('title', 'Disable persistent link');
		});

		it('flips the value on click', () => {
			const setPersistentWebLink = vi.fn().mockResolvedValue(undefined);
			render(
				<LiveOverlayPanel
					{...createDefaultProps({ persistentWebLink: false, setPersistentWebLink })}
				/>
			);

			fireEvent.click(screen.getByRole('switch', { name: 'Persistent Web Link' }));
			expect(setPersistentWebLink).toHaveBeenCalledWith(true);
		});
	});

	// -----------------------------------------------------------------------
	// Custom Port
	// -----------------------------------------------------------------------
	describe('custom port', () => {
		it('renders Custom Port section', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
			expect(screen.getByText('Custom Port')).toBeTruthy();
		});

		it('shows port input when custom port is enabled', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ webInterfaceUseCustomPort: true })} />);
			expect(screen.getByPlaceholderText('8080')).toBeTruthy();
		});

		it('does not show port input when custom port is disabled', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ webInterfaceUseCustomPort: false })} />);
			expect(screen.queryByPlaceholderText('8080')).toBeNull();
		});

		it('calls setWebInterfaceCustomPort on port input change', () => {
			const setWebInterfaceCustomPort = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						webInterfaceUseCustomPort: true,
						setWebInterfaceCustomPort,
					})}
				/>
			);

			fireEvent.change(screen.getByPlaceholderText('8080'), {
				target: { value: '9090' },
			});
			expect(setWebInterfaceCustomPort).toHaveBeenCalledWith(9090);
		});

		it('strips non-numeric characters from port input', () => {
			const setWebInterfaceCustomPort = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						webInterfaceUseCustomPort: true,
						setWebInterfaceCustomPort,
					})}
				/>
			);

			fireEvent.change(screen.getByPlaceholderText('8080'), {
				target: { value: 'abc' },
			});
			expect(setWebInterfaceCustomPort).toHaveBeenCalledWith(0);
		});

		it('clamps port to 1024-65535 on blur', () => {
			const setWebInterfaceCustomPort = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						webInterfaceUseCustomPort: true,
						webInterfaceCustomPort: 80,
						setWebInterfaceCustomPort,
					})}
				/>
			);

			fireEvent.blur(screen.getByPlaceholderText('8080'));
			expect(setWebInterfaceCustomPort).toHaveBeenCalledWith(1024);
		});

		it('restarts web server on blur when live mode is active', () => {
			const restartWebServer = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						webInterfaceUseCustomPort: true,
						isLiveMode: true,
						restartWebServer,
					})}
				/>
			);

			fireEvent.blur(screen.getByPlaceholderText('8080'));
			expect(restartWebServer).toHaveBeenCalled();
		});

		it('restarts tunnel along with web server when tunnel is connected', async () => {
			const restartWebServer = vi.fn().mockResolvedValue(null);
			const restartTunnel = vi.fn().mockResolvedValue(undefined);
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						webInterfaceUseCustomPort: true,
						isLiveMode: true,
						tunnelStatus: 'connected',
						restartWebServer,
						restartTunnel,
					})}
				/>
			);

			fireEvent.blur(screen.getByPlaceholderText('8080'));
			// handleServerRestart is async - flush microtasks
			await vi.waitFor(() => {
				expect(restartWebServer).toHaveBeenCalled();
				expect(restartTunnel).toHaveBeenCalled();
			});
		});

		it('clamps and restarts on Enter key', () => {
			const setWebInterfaceCustomPort = vi.fn();
			const restartWebServer = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						webInterfaceUseCustomPort: true,
						webInterfaceCustomPort: 999,
						setWebInterfaceCustomPort,
						isLiveMode: true,
						restartWebServer,
					})}
				/>
			);

			fireEvent.keyDown(screen.getByPlaceholderText('8080'), { key: 'Enter' });
			expect(setWebInterfaceCustomPort).toHaveBeenCalledWith(1024);
			expect(restartWebServer).toHaveBeenCalled();
		});

		it('shows apply hint when in live mode', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						webInterfaceUseCustomPort: true,
						isLiveMode: true,
					})}
				/>
			);
			expect(screen.getByText('Press Enter or click away to apply')).toBeTruthy();
		});

		it('shows port range hint when not in live mode', () => {
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						webInterfaceUseCustomPort: true,
						isLiveMode: false,
					})}
				/>
			);
			expect(screen.getByText('Port range: 1024-65535')).toBeTruthy();
		});
	});

	// -----------------------------------------------------------------------
	// URL Tab Selector
	// -----------------------------------------------------------------------
	describe('URL tab selector', () => {
		it('shows Local/Remote tabs when tunnel is connected', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'connected' })} />);
			expect(screen.getByText('Local')).toBeTruthy();
			expect(screen.getByText('Remote')).toBeTruthy();
		});

		it('does not show tabs when tunnel is not connected', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'off' })} />);
			expect(screen.queryByText('Local')).toBeNull();
			expect(screen.queryByText('Remote')).toBeNull();
		});

		it('calls setActiveUrlTab when Local tab is clicked', () => {
			const setActiveUrlTab = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						tunnelStatus: 'connected',
						setActiveUrlTab,
					})}
				/>
			);

			fireEvent.click(screen.getByText('Local'));
			expect(setActiveUrlTab).toHaveBeenCalledWith('local');
		});

		it('calls setActiveUrlTab when Remote tab is clicked', () => {
			const setActiveUrlTab = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						tunnelStatus: 'connected',
						setActiveUrlTab,
					})}
				/>
			);

			fireEvent.click(screen.getByText('Remote'));
			expect(setActiveUrlTab).toHaveBeenCalledWith('remote');
		});

		it('supports arrow key navigation when tunnel is connected', () => {
			const setActiveUrlTab = vi.fn();
			const { container } = render(
				<LiveOverlayPanel
					{...createDefaultProps({
						tunnelStatus: 'connected',
						setActiveUrlTab,
					})}
				/>
			);

			const panel = container.firstElementChild!;
			fireEvent.keyDown(panel, { key: 'ArrowLeft' });
			expect(setActiveUrlTab).toHaveBeenCalledWith('local');

			fireEvent.keyDown(panel, { key: 'ArrowRight' });
			expect(setActiveUrlTab).toHaveBeenCalledWith('remote');
		});

		it('ignores arrow keys when tunnel is not connected', () => {
			const setActiveUrlTab = vi.fn();
			const { container } = render(
				<LiveOverlayPanel
					{...createDefaultProps({
						tunnelStatus: 'off',
						setActiveUrlTab,
					})}
				/>
			);

			const panel = container.firstElementChild!;
			fireEvent.keyDown(panel, { key: 'ArrowLeft' });
			fireEvent.keyDown(panel, { key: 'ArrowRight' });
			expect(setActiveUrlTab).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// Copy & Open
	// -----------------------------------------------------------------------
	describe('copy and open actions', () => {
		it('copies local URL and sets flash on copy button click', async () => {
			const { safeClipboardWrite } = await import('../../../../renderer/utils/clipboard');
			const setCopyFlash = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						activeUrlTab: 'local',
						setCopyFlash,
					})}
				/>
			);

			fireEvent.click(screen.getByTitle('Copy URL'));
			expect(safeClipboardWrite).toHaveBeenCalledWith('http://192.168.1.10:3456');
			expect(setCopyFlash).toHaveBeenCalledWith('Local URL copied!');
		});

		it('copies tunnel URL when on remote tab', async () => {
			const { safeClipboardWrite } = await import('../../../../renderer/utils/clipboard');
			const setCopyFlash = vi.fn();
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						activeUrlTab: 'remote',
						tunnelUrl: 'https://tunnel.example.com',
						tunnelStatus: 'connected',
						setCopyFlash,
					})}
				/>
			);

			fireEvent.click(screen.getByTitle('Copy URL'));
			expect(safeClipboardWrite).toHaveBeenCalledWith('https://tunnel.example.com');
			expect(setCopyFlash).toHaveBeenCalledWith('Remote URL copied!');
		});

		it('shows, copies, and encodes the stable link as the Remote URL when it is on', async () => {
			const { safeClipboardWrite } = await import('../../../../renderer/utils/clipboard');
			const setCopyFlash = vi.fn();
			const url = 'https://runmaestro.ai/r/slug#tok';
			render(
				<LiveOverlayPanel
					{...createDefaultProps({
						activeUrlTab: 'remote',
						tunnelUrl: 'https://abc.trycloudflare.com/tok',
						tunnelStatus: 'connected',
						setCopyFlash,
						stableLink: {
							url,
							slug: 'slug',
							blocker: null,
							lastPublish: null,
							addressPending: false,
						},
					})}
				/>
			);

			expect(screen.getByTestId('qr-code')).toHaveAttribute('data-value', url);
			fireEvent.click(screen.getByTitle('Copy URL'));
			expect(safeClipboardWrite).toHaveBeenCalledWith(url);
			expect(setCopyFlash).toHaveBeenCalledWith('Stable link copied!');
		});

		it('opens local URL in browser on Open button click', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ activeUrlTab: 'local' })} />);

			fireEvent.click(screen.getByTitle('Open in Browser'));
			expect((window as any).maestro.shell.openExternal).toHaveBeenCalledWith(
				'http://192.168.1.10:3456'
			);
		});

		it('shows copy flash overlay when copyFlash is set', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ copyFlash: 'Local URL copied!' })} />);
			expect(screen.getByText('Local URL copied!')).toBeTruthy();
		});

		it('shows loading overlay when tunnel is starting', () => {
			render(<LiveOverlayPanel {...createDefaultProps({ tunnelStatus: 'starting' })} />);
			expect(screen.getByText('Starting tunnel...')).toBeTruthy();
		});
	});

	// -----------------------------------------------------------------------
	// Action Buttons
	// -----------------------------------------------------------------------
	describe('action buttons', () => {
		it('renders Open in Browser and Turn Off buttons', () => {
			render(<LiveOverlayPanel {...createDefaultProps()} />);
			const buttons = screen.getAllByText('Open in Browser');
			expect(buttons.length).toBeGreaterThan(0);
			expect(screen.getByText('Turn Off Web Interface')).toBeTruthy();
		});

		it('calls toggleGlobalLive and closes overlay on Turn Off click', () => {
			const toggleGlobalLive = vi.fn();
			const setLiveOverlayOpen = vi.fn();
			render(
				<LiveOverlayPanel {...createDefaultProps({ toggleGlobalLive, setLiveOverlayOpen })} />
			);

			fireEvent.click(screen.getByText('Turn Off Web Interface'));
			expect(toggleGlobalLive).toHaveBeenCalledOnce();
			expect(setLiveOverlayOpen).toHaveBeenCalledWith(false);
		});
	});
});
