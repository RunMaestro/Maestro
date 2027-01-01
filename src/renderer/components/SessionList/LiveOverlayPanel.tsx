import { memo, useRef, useEffect, useState, useCallback } from 'react';
import { Copy, ExternalLink, Laptop } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import type { Theme } from '../../types';
import { safeClipboardWrite } from '../../utils/clipboard';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { isWebDesktop } from '../../utils/runtimeContext';

import type { TunnelStatus } from '../../hooks/remote/useLiveOverlay';
import { openUrl } from '../../utils/openUrl';
import { useModalStore } from '../../stores/modalStore';
import { confirmDisconnectEveryone } from '../../services/disconnectEveryone';
import { useEventListener } from '../../hooks/utils/useEventListener';
import type { NamedTunnelSummary } from '../../../shared/liveMode';
import { NamedTunnelSection } from './NamedTunnelSection';
import { StableLinkSection } from './StableLinkSection';
import { DevServersSection } from './DevServersSection';
import { HttpsSection } from './HttpsSection';
import { PortField } from './PortField';
import type { StableLinkAction, StableLinkSummary } from '../../../shared/stableLink';
import { toHttpsUrl, type WebHttpsChange, type WebHttpsStatus } from '../../../shared/webHttps';

/**
 * "On" in this panel is green rather than the theme accent: the URL, the dot
 * indicators, and the Local pill are all green, so an accent-colored track would
 * read as a different kind of state.
 */
const LIVE_ON_COLOR = '#22c55e';

/** Gap kept between the panel's bottom edge and the bottom of the window. */
const VIEWPORT_PADDING_PX = 8;

interface LiveOverlayPanelProps {
	theme: Theme;
	webInterfaceUrl: string;
	tunnelStatus: TunnelStatus;
	tunnelUrl: string | null;
	tunnelError: string | null;
	cloudflaredInstalled: boolean | null;
	activeUrlTab: 'local' | 'remote';
	setActiveUrlTab: (tab: 'local' | 'remote') => void;
	copyFlash: string | null;
	setCopyFlash: (msg: string | null) => void;
	handleTunnelToggle: () => void;
	persistentWebLink: boolean;
	setPersistentWebLink: (v: boolean) => Promise<void>;
	webInterfaceUseCustomPort: boolean;
	webInterfaceCustomPort: number;
	setWebInterfaceUseCustomPort: (v: boolean) => void;
	setWebInterfaceCustomPort: (v: number) => void;
	isLiveMode: boolean;
	toggleGlobalLive: () => Promise<void>;
	setLiveOverlayOpen: (open: boolean) => void;
	restartWebServer: () => Promise<string | null>;
	restartTunnel: () => Promise<void>;
	namedTunnel: NamedTunnelSummary | null;
	saveNamedTunnel: (input: { hostname: string; tunnel: string } | null) => Promise<string | null>;
	stableLink: StableLinkSummary | null;
	changeStableLink: (action: StableLinkAction) => Promise<string | null>;
	/** Null until main has answered. */
	https: WebHttpsStatus | null;
	changeHttps: (change: WebHttpsChange) => Promise<string | null>;
}

export const LiveOverlayPanel = memo(function LiveOverlayPanel({
	theme,
	webInterfaceUrl,
	tunnelStatus,
	tunnelUrl,
	tunnelError,
	cloudflaredInstalled,
	activeUrlTab,
	setActiveUrlTab,
	copyFlash,
	setCopyFlash,
	handleTunnelToggle,
	persistentWebLink,
	setPersistentWebLink,
	webInterfaceUseCustomPort,
	webInterfaceCustomPort,
	setWebInterfaceUseCustomPort,
	setWebInterfaceCustomPort,
	isLiveMode,
	toggleGlobalLive,
	setLiveOverlayOpen,
	restartWebServer,
	restartTunnel,
	namedTunnel,
	saveNamedTunnel,
	stableLink,
	changeStableLink,
	https,
	changeHttps,
}: LiveOverlayPanelProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const [isPersistPending, setIsPersistPending] = useState(false);
	const [editingNamedTunnel, setEditingNamedTunnel] = useState(false);
	const [position, setPosition] = useState<{
		top?: number;
		bottom?: number;
		left: number;
		maxHeight: number;
		openUpward: boolean;
	} | null>(null);

	// Position relative to the parent (LIVE button wrapper) using fixed positioning.
	// Opens upward when anchored near the bottom of the viewport (such as the sidebar
	// footer) so the panel and QR code never clip off the bottom edge.
	const measurePosition = useCallback(() => {
		const parent = containerRef.current?.parentElement;
		if (!parent) return;
		const rect = parent.getBoundingClientRect();
		const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - VIEWPORT_PADDING_PX);
		const spaceAbove = Math.max(0, rect.top - VIEWPORT_PADDING_PX);
		const openUpward = spaceBelow < 240 && spaceAbove > spaceBelow;
		const panelWidth = 320;
		const clampedLeft = Math.max(
			VIEWPORT_PADDING_PX,
			Math.min(rect.left, window.innerWidth - panelWidth - VIEWPORT_PADDING_PX)
		);
		setPosition({
			top: openUpward ? undefined : rect.bottom,
			bottom: openUpward ? window.innerHeight - rect.top : undefined,
			left: clampedLeft,
			maxHeight: openUpward ? spaceAbove : spaceBelow,
			openUpward,
		});
	}, []);

	useEffect(() => {
		measurePosition();
		containerRef.current?.focus();
	}, [measurePosition]);

	useEventListener('resize', measurePosition);

	// Restart web server and tunnel together so URL/QR stay in sync
	const handleServerRestart = useCallback(async () => {
		if (!isLiveMode) return;
		await restartWebServer();
		await restartTunnel();
	}, [isLiveMode, restartWebServer, restartTunnel]);

	// After a port setting changed: give it a moment to reach main first.
	const restartIfLive = () => {
		if (isLiveMode) setTimeout(() => void handleServerRestart(), 100);
	};

	// Built from the HTTP address, which follows the machine between networks.
	const localUrl = https?.url ? toHttpsUrl(webInterfaceUrl, https.port) : webInterfaceUrl;

	// With the stable link on, the Remote URL and its QR code are the fixed
	// runmaestro.ai link, not this run's trycloudflare.com address. A named
	// tunnel already has a fixed address of its own.
	const useStableLink = !!stableLink?.url && !namedTunnel;
	const remoteUrl = useStableLink ? stableLink!.url : tunnelUrl;
	// The stable link needs the Persistent Web Link, so main turns it on with
	// the link and the toggle stays on while the link does. Locked only while it
	// really is on: a link left without one keeps the toggle usable.
	const persistLocked = !!stableLink && persistentWebLink;

	const handlePersistToggle = useCallback(async () => {
		setIsPersistPending(true);
		try {
			await setPersistentWebLink(!persistentWebLink);
		} finally {
			setIsPersistPending(false);
		}
	}, [setPersistentWebLink, persistentWebLink]);

	return (
		<div
			ref={containerRef}
			className={`fixed ${position?.openUpward ? 'pb-2' : 'pt-2'} z-50 outline-none flex flex-col`}
			style={{
				width: '320px',
				maxHeight: position ? `${position.maxHeight}px` : undefined,
				top: position?.top !== undefined ? `${position.top}px` : undefined,
				bottom: position?.bottom !== undefined ? `${position.bottom}px` : undefined,
				left: position ? `${position.left}px` : 0,
				visibility: position ? 'visible' : 'hidden',
			}}
			tabIndex={-1}
			onKeyDown={(e) => {
				if (tunnelStatus === 'connected') {
					if (e.key === 'ArrowLeft') {
						setActiveUrlTab('local');
					} else if (e.key === 'ArrowRight') {
						setActiveUrlTab('remote');
					}
				}
			}}
		>
			<div
				className="min-h-0 rounded-lg shadow-2xl overflow-y-auto scrollbar-thin"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					border: `1px solid ${theme.colors.border}`,
				}}
			>
				{/* Description Header */}
				<div className="p-3 border-b" style={{ borderColor: theme.colors.border }}>
					<div className="text-xs-plus leading-relaxed" style={{ color: theme.colors.textDim }}>
						Control your agents from your phone or tablet.
						{tunnelStatus === 'connected' ? (
							<span className="text-blue-400">
								{' '}
								Remote tunnel active - access Maestro from anywhere, even outside your network.
							</span>
						) : (
							<span>
								{' '}
								Scan the QR code on your local network, or enable remote control to control Maestro
								from anywhere.
							</span>
						)}
					</div>
				</div>
				{/* Connection Settings Toggles */}
				<div className="p-3 border-b space-y-3" style={{ borderColor: theme.colors.border }}>
					{/* Remote Access Toggle */}
					<div>
						<div className="flex items-center justify-between gap-2">
							<div>
								<div
									className="text-2xs uppercase font-bold"
									style={{ color: theme.colors.textDim }}
								>
									Remote Control
								</div>
								<div className="text-3xs mt-0.5">
									<span style={{ color: theme.colors.textDim, opacity: 0.7 }}>
										Uses Cloudflare tunnel for access outside your network.
									</span>
									{cloudflaredInstalled && !namedTunnel && !editingNamedTunnel && (
										<>
											{' '}
											<button
												type="button"
												onClick={() => setEditingNamedTunnel(true)}
												className="text-blue-400 hover:underline"
											>
												Use your own domain
											</button>
										</>
									)}
								</div>
								{cloudflaredInstalled === false && (
									<div className="text-3xs mt-1" style={{ color: theme.colors.warning }}>
										Install cloudflared to enable
									</div>
								)}
								{tunnelStatus === 'starting' && (
									<div
										className="flex items-center gap-1.5 text-3xs mt-1"
										style={{ color: theme.colors.success }}
										role="status"
										aria-live="polite"
									>
										<div
											className="w-2 h-2 border border-t-transparent rounded-full animate-spin"
											style={{ borderColor: theme.colors.success, borderTopColor: 'transparent' }}
										/>
										<span>Starting tunnel… (can take up to 30s)</span>
									</div>
								)}
							</div>

							{/* Toggle Switch */}
							<ToggleSwitch
								checked={tunnelStatus === 'connected'}
								onChange={handleTunnelToggle}
								theme={theme}
								activeColor={LIVE_ON_COLOR}
								disabled={!cloudflaredInstalled}
								busy={tunnelStatus === 'starting'}
								ariaLabel="Remote Control"
								title={
									!cloudflaredInstalled
										? 'cloudflared not installed'
										: tunnelStatus === 'starting'
											? 'Starting tunnel…'
											: tunnelStatus === 'connected'
												? 'Disable remote control'
												: 'Enable remote control'
								}
							/>
						</div>

						{/* Error Message */}
						{tunnelStatus === 'error' && tunnelError && (
							<div className="mt-2 text-2xs" style={{ color: theme.colors.error }}>
								{tunnelError}
							</div>
						)}

						{/* Your own domain: a named tunnel keeps one remote address */}
						{cloudflaredInstalled !== false && (
							<NamedTunnelSection
								theme={theme}
								namedTunnel={namedTunnel}
								saveNamedTunnel={saveNamedTunnel}
								persistentWebLink={persistentWebLink}
								setCopyFlash={setCopyFlash}
								editing={editingNamedTunnel}
								onEditingChange={setEditingNamedTunnel}
							/>
						)}

						{/* Install Instructions (when cloudflared not found) */}
						{cloudflaredInstalled === false && (
							<div
								className="mt-2 p-2 rounded text-2xs"
								style={{ backgroundColor: theme.colors.bgActivity }}
							>
								<div className="font-medium mb-1">To enable remote control:</div>
								<div className="opacity-70 font-mono">brew install cloudflared</div>
								<button
									type="button"
									onClick={() =>
										openUrl(
											'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/'
										)
									}
									className="text-blue-400 hover:underline mt-1 block"
								>
									Other platforms →
								</button>
							</div>
						)}
					</div>

					{/* Persistent Web Link Toggle. Locked on while the stable link is on:
					    main turns it on with the stable link, which needs it. */}
					<div
						className="flex items-center justify-between gap-2"
						style={persistLocked ? { opacity: 0.5 } : undefined}
					>
						<div>
							<div className="text-2xs uppercase font-bold" style={{ color: theme.colors.textDim }}>
								Persistent Web Link
							</div>
							<div
								className="text-3xs mt-0.5"
								style={{ color: theme.colors.textDim, opacity: 0.7 }}
							>
								{persistLocked
									? 'Stable Link requires Persistent Web Link.'
									: namedTunnel
										? 'Same local and remote URL after restarts and updates.'
										: stableLink
											? 'Same local URL and stable link after restarts and updates.'
											: 'Same local URL after restarts and updates. The remote URL still changes unless you turn on Stable Link or use your own domain.'}
							</div>
						</div>

						{/* Toggle Switch */}
						<ToggleSwitch
							checked={persistentWebLink}
							onChange={() => void handlePersistToggle()}
							theme={theme}
							activeColor={LIVE_ON_COLOR}
							disabled={persistLocked}
							busy={isPersistPending}
							ariaLabel="Persistent Web Link"
							title={
								persistLocked
									? 'Stable Link requires Persistent Web Link'
									: persistentWebLink
										? 'Disable persistent link'
										: 'Enable persistent link'
							}
						/>
					</div>

					{/* Stable Link: one fixed remote address through runmaestro.ai */}
					{cloudflaredInstalled !== false && (!namedTunnel || stableLink) && (
						<StableLinkSection
							theme={theme}
							stableLink={stableLink}
							changeStableLink={changeStableLink}
							activeColor={LIVE_ON_COLOR}
							setCopyFlash={setCopyFlash}
						/>
					)}

					{https && (
						<HttpsSection
							theme={theme}
							https={https}
							changeHttps={changeHttps}
							activeColor={LIVE_ON_COLOR}
							setCopyFlash={setCopyFlash}
						/>
					)}

					{/* Custom Port Toggle */}
					<div>
						<div className="flex items-center justify-between gap-2">
							<div>
								<div
									className="text-2xs uppercase font-bold"
									style={{ color: theme.colors.textDim }}
								>
									Custom Port
								</div>
								<div
									className="text-3xs mt-0.5"
									style={{ color: theme.colors.textDim, opacity: 0.7 }}
								>
									For static proxy routes
								</div>
							</div>

							{/* Toggle Switch */}
							<ToggleSwitch
								checked={webInterfaceUseCustomPort}
								onChange={(next) => {
									setWebInterfaceUseCustomPort(next);
									restartIfLive();
								}}
								theme={theme}
								activeColor={LIVE_ON_COLOR}
								ariaLabel="Custom Port"
								title={webInterfaceUseCustomPort ? 'Use random port' : 'Use custom port'}
							/>
						</div>

						{webInterfaceUseCustomPort && (
							<PortField
								theme={theme}
								port={webInterfaceCustomPort}
								onCommit={(port) => {
									setWebInterfaceCustomPort(port);
									restartIfLive();
								}}
								ariaLabel="Custom port number"
								hint={isLiveMode ? 'Press Enter or click away to apply' : 'Port range: 1024-65535'}
							/>
						)}
					</div>
				</div>

				{/* Dev Servers: auto-managed and detected local dev sites */}
				<DevServersSection theme={theme} activeUrlTab={activeUrlTab} setCopyFlash={setCopyFlash} />

				{/* URL and QR Code Section */}
				<div className="p-3 border-b" style={{ borderColor: theme.colors.border }}>
					{/* URL Display */}
					<div className="flex items-center gap-2 mb-3">
						<div
							className={`flex-1 text-xs-plus font-mono truncate select-all ${
								activeUrlTab === 'local' ? 'text-green-400' : 'text-blue-400'
							}`}
							title={activeUrlTab === 'local' ? localUrl : remoteUrl || ''}
						>
							{(activeUrlTab === 'local' ? localUrl : remoteUrl || '').replace(
								// "https://" stays on the local address: it is what tells the two apart.
								activeUrlTab === 'local' ? /^http:\/\// : /^https?:\/\//,
								''
							)}
						</div>
						<button
							type="button"
							onClick={() => {
								const url = activeUrlTab === 'local' ? localUrl : remoteUrl;
								if (url) {
									safeClipboardWrite(url);
									setCopyFlash(
										activeUrlTab === 'local'
											? 'Local URL copied!'
											: useStableLink
												? 'Stable link copied!'
												: 'Remote URL copied!'
									);
								}
							}}
							className="p-1.5 rounded hover:bg-white/10 transition-colors shrink-0"
							title="Copy URL"
						>
							<Copy className="w-3 h-3" style={{ color: theme.colors.textDim }} />
						</button>
						<button
							type="button"
							onClick={() => {
								const url = activeUrlTab === 'local' ? localUrl : tunnelUrl || remoteUrl;
								if (url) openUrl(url);
							}}
							className="p-1.5 rounded hover:bg-white/10 transition-colors shrink-0"
							title="Open in Browser"
						>
							<ExternalLink className="w-3 h-3" style={{ color: theme.colors.textDim }} />
						</button>
					</div>

					{/* QR Code with optional loading overlay */}
					<div className="relative">
						<div className="p-2 rounded" style={{ backgroundColor: 'white' }}>
							<QRCodeSVG
								value={activeUrlTab === 'local' ? localUrl : remoteUrl || localUrl}
								size={220}
								bgColor="#FFFFFF"
								fgColor="#000000"
								style={{ width: '100%', height: 'auto' }}
							/>
						</div>

						{/* Loading overlay when tunnel is starting */}
						{tunnelStatus === 'starting' && (
							<div
								className="absolute inset-0 flex flex-col items-center justify-center rounded"
								style={{ backgroundColor: 'rgba(0,0,0,0.85)' }}
							>
								<div className="w-8 h-8 border-2 border-white border-t-transparent rounded-full animate-spin mb-3" />
								<div className="text-white text-xs-plus font-medium">Starting tunnel...</div>
							</div>
						)}

						{/* Copy flash notice */}
						{copyFlash && (
							<div
								className="absolute inset-0 flex items-center justify-center rounded pointer-events-none animate-pulse"
								style={{ backgroundColor: 'rgba(0,0,0,0.75)' }}
							>
								<div
									className="px-4 py-2 rounded-full text-xs font-bold"
									style={{
										backgroundColor: activeUrlTab === 'local' ? '#22c55e' : '#3b82f6',
										color: 'white',
									}}
								>
									{copyFlash}
								</div>
							</div>
						)}
					</div>

					{/* Local/Remote Pill Selector - Only shown when tunnel is connected */}
					{tunnelStatus === 'connected' && (
						<div className="mt-3 flex flex-col items-center gap-2">
							<div
								className="inline-flex rounded-full p-0.5"
								style={{ backgroundColor: theme.colors.bgActivity }}
							>
								<button
									type="button"
									onClick={() => setActiveUrlTab('local')}
									className={`px-4 py-1 text-2xs font-bold uppercase rounded-full transition-all ${
										activeUrlTab === 'local'
											? 'bg-green-500 text-white shadow-sm'
											: 'hover:bg-white/10'
									}`}
									style={activeUrlTab !== 'local' ? { color: theme.colors.textDim } : {}}
								>
									Local
								</button>
								<button
									type="button"
									onClick={() => setActiveUrlTab('remote')}
									className={`px-4 py-1 text-2xs font-bold uppercase rounded-full transition-all ${
										activeUrlTab === 'remote'
											? 'bg-blue-500 text-white shadow-sm'
											: 'hover:bg-white/10'
									}`}
									style={activeUrlTab !== 'remote' ? { color: theme.colors.textDim } : {}}
								>
									Remote
								</button>
							</div>
							{/* Dot indicators */}
							<div className="flex gap-1.5">
								<div
									className={`w-1.5 h-1.5 rounded-full transition-colors cursor-pointer ${
										activeUrlTab === 'local' ? 'bg-green-500' : 'bg-gray-600'
									}`}
									onClick={() => setActiveUrlTab('local')}
								/>
								<div
									className={`w-1.5 h-1.5 rounded-full transition-colors cursor-pointer ${
										activeUrlTab === 'remote' ? 'bg-blue-500' : 'bg-gray-600'
									}`}
									onClick={() => setActiveUrlTab('remote')}
								/>
							</div>
						</div>
					)}
					<button
						type="button"
						onClick={() => {
							const url = activeUrlTab === 'local' ? localUrl : tunnelUrl;
							if (url) openUrl(url);
						}}
						className="mt-3 w-full py-1.5 rounded text-2xs font-medium transition-colors hover:bg-white/10 border"
						style={{
							color: activeUrlTab === 'local' ? '#4ade80' : '#60a5fa',
							borderColor:
								activeUrlTab === 'local' ? 'rgba(74, 222, 128, 0.3)' : 'rgba(96, 165, 250, 0.3)',
						}}
					>
						Open in Browser
					</button>
				</div>

				{/* Turn Off Web Interface */}
				<div className="p-3">
					<button
						type="button"
						onClick={() => {
							void toggleGlobalLive();
							setLiveOverlayOpen(false);
						}}
						className="w-full py-1.5 rounded text-2xs font-medium transition-colors border hover:opacity-80"
						style={{
							color: theme.colors.error,
							borderColor: `color-mix(in srgb, ${theme.colors.error} 30%, transparent)`,
							backgroundColor: `color-mix(in srgb, ${theme.colors.error} 10%, transparent)`,
						}}
					>
						Turn Off Web Interface
					</button>
					{!isWebDesktop() && (
						<button
							type="button"
							onClick={() => {
								setLiveOverlayOpen(false);
								confirmDisconnectEveryone();
							}}
							title="Cut off every browser, phone and voice device, and replace the web link"
							className="w-full mt-2 py-1.5 rounded text-2xs font-medium whitespace-nowrap transition-colors border hover:opacity-80"
							style={{
								color: theme.colors.error,
								borderColor: `color-mix(in srgb, ${theme.colors.error} 30%, transparent)`,
							}}
						>
							Disconnect Everyone
						</button>
					)}
				</div>

				{/* Remote Desktop Access (Inbound Pairing) */}
				{!isWebDesktop() && (
					<div className="p-3 border-t" style={{ borderColor: theme.colors.border }}>
						<div className="flex items-center justify-between gap-2">
							<div>
								<div
									className="text-2xs uppercase font-bold"
									style={{ color: theme.colors.textDim }}
								>
									Remote Desktop Access
								</div>
								<div
									className="text-3xs mt-0.5"
									style={{ color: theme.colors.textDim, opacity: 0.7 }}
								>
									Let another Maestro control this computer
								</div>
							</div>
							<button
								type="button"
								aria-label="Pair for Remote Desktop Access"
								onClick={() => {
									setLiveOverlayOpen(false);
									useModalStore.getState().openModal('remoteDesktopAccess');
								}}
								className="px-2.5 py-1 rounded text-2xs font-medium border flex items-center gap-1.5 shrink-0 transition-colors hover:bg-white/10"
								style={{
									color: theme.colors.textMain,
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgActivity,
								}}
							>
								<Laptop className="w-3 h-3 shrink-0" style={{ color: theme.colors.textDim }} />
								<span>Pair</span>
							</button>
						</div>
					</div>
				)}
			</div>
		</div>
	);
});
