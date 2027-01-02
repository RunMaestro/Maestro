import { memo, useCallback, useState, type ReactNode } from 'react';
import { Laptop, Radio } from 'lucide-react';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import type { UseLiveModeReturn } from '../../hooks/remote/useLiveMode';
import type { UseLiveOverlayReturn } from '../../hooks/remote/useLiveOverlay';
import { confirmDisconnectEveryone } from '../../services/disconnectEveryone';
import { useModalStore } from '../../stores/modalStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { Theme } from '../../types';
import { openUrl } from '../../utils/openUrl';
import { toHttpsUrl } from '../../../shared/webHttps';
import { ActionButton } from '../RemoteDesktopAccess/parts';
import { Modal } from '../ui/Modal';
import { Spinner } from '../ui/Spinner';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { HttpsRow } from './HttpsRow';
import { PortField } from './PortField';
import { RemoteAddressRow } from './RemoteAddressRow';
import { RemoteConnectPane } from './RemoteConnectPane';
import { RemoteControlRow } from './RemoteControlRow';

/**
 * "On" in this modal is green rather than the theme accent, like the Left Bar
 * icon that opens it: the switches, the address and the Local pill all say
 * whether this computer can be reached.
 */
const LIVE_ON_COLOR = '#22c55e';

const CLOUDFLARED_DOWNLOADS_URL =
	'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';

interface RemoteControlModalProps extends UseLiveModeReturn {
	theme: Theme;
	connection: UseLiveOverlayReturn;
	onClose: () => void;
}

function Section({ theme, label, children }: { theme: Theme; label: string; children: ReactNode }) {
	return (
		<section
			aria-label={label}
			className="space-y-4 pt-5 mt-5 border-t first:pt-0 first:mt-0 first:border-t-0"
			style={{ borderColor: theme.colors.border }}
		>
			<h3
				className="text-2xs font-bold uppercase tracking-wider"
				style={{ color: theme.colors.textDim }}
			>
				{label}
			</h3>
			{children}
		</section>
	);
}

/** The web interface: whether it is on, where to open it, and who can reach it. */
export const RemoteControlModal = memo(function RemoteControlModal({
	theme,
	connection,
	onClose,
	isLiveMode,
	webInterfaceUrl,
	toggleGlobalLive,
	restartWebServer,
}: RemoteControlModalProps) {
	const {
		cloudflaredInstalled,
		tunnelStatus,
		tunnelUrl,
		tunnelError,
		activeUrlTab,
		setActiveUrlTab,
		handleTunnelToggle,
		restartTunnel,
		namedTunnel,
		saveNamedTunnel,
		stableLink,
		changeStableLink,
		https,
		changeHttps,
	} = connection;

	const persistentWebLink = useSettingsStore((s) => s.persistentWebLink);
	const useCustomPort = useSettingsStore((s) => s.webInterfaceUseCustomPort);
	const customPort = useSettingsStore((s) => s.webInterfaceCustomPort);
	const { setPersistentWebLink, setWebInterfaceUseCustomPort, setWebInterfaceCustomPort } =
		useSettingsStore.getState();

	const [switching, setSwitching] = useState(false);
	const [persistPending, setPersistPending] = useState(false);

	const switchWebInterface = useCallback(async () => {
		setSwitching(true);
		try {
			await toggleGlobalLive();
		} finally {
			setSwitching(false);
		}
	}, [toggleGlobalLive]);

	// After a port setting changed: give it a moment to reach main first. The
	// server and the tunnel restart together so the address and QR stay in sync.
	const restartIfLive = () => {
		if (!isLiveMode) return;
		setTimeout(() => {
			void restartWebServer().then(() => restartTunnel());
		}, 100);
	};

	const changePersistentWebLink = async (next: boolean) => {
		setPersistPending(true);
		try {
			await setPersistentWebLink(next);
		} finally {
			setPersistPending(false);
		}
	};

	// Built from the HTTP address, which follows the machine between networks.
	const liveUrl = isLiveMode ? webInterfaceUrl : null;
	const localUrl = liveUrl && https?.url ? toHttpsUrl(liveUrl, https.port) : liveUrl;
	// With the stable link on, the remote address is the fixed runmaestro.ai link,
	// not this run's trycloudflare.com address. A named tunnel already has a fixed
	// address of its own.
	const remoteUrl = (!namedTunnel && stableLink?.url) || tunnelUrl;
	// The stable link needs the Persistent Web Link, so main turns it on with the
	// link and the switch stays on while the link does. Locked only while it really
	// is on: a link left without one keeps the switch usable.
	const persistLocked = !!stableLink && persistentWebLink;

	return (
		<Modal
			theme={theme}
			title="Remote Control Web Interface"
			priority={MODAL_PRIORITIES.REMOTE_CONTROL}
			onClose={onClose}
			headerVariant="surface"
			headerIcon={
				<Radio
					className="w-5 h-5"
					style={{ color: isLiveMode ? LIVE_ON_COLOR : theme.colors.textDim }}
				/>
			}
			headerActions={
				<ToggleSwitch
					checked={isLiveMode}
					onChange={() => void switchWebInterface()}
					theme={theme}
					activeColor={LIVE_ON_COLOR}
					busy={switching}
					showState
					ariaLabel="Web interface"
					title={isLiveMode ? 'Turn off the web interface' : 'Turn on the web interface'}
				/>
			}
			width={760}
			resizeKey="remote-control"
			defaultSize={{ width: 760, height: 800 }}
			minSize={{ width: 620, height: 360 }}
			fitContentHeight
			testId="remote-control-modal"
			contentClassName="flex-1 min-h-0 overflow-y-auto scrollbar-thin flex select-none"
		>
			<div className="w-[260px] shrink-0 p-6">
				<div className="sticky top-6">
					<RemoteConnectPane
						theme={theme}
						localUrl={localUrl}
						remoteUrl={remoteUrl}
						tunnelStatus={tunnelStatus}
						activeUrlTab={activeUrlTab}
						setActiveUrlTab={setActiveUrlTab}
						activeColor={LIVE_ON_COLOR}
						switching={switching}
						onTurnOn={() => void switchWebInterface()}
					/>
				</div>
			</div>

			<div className="flex-1 min-w-0 p-6 border-l" style={{ borderColor: theme.colors.border }}>
				<Section theme={theme} label="From anywhere">
					<RemoteControlRow
						theme={theme}
						title="Cloudflare Tunnel"
						description="Reach Maestro from outside your network."
						control={
							<ToggleSwitch
								checked={tunnelStatus === 'connected'}
								onChange={() => void handleTunnelToggle()}
								theme={theme}
								activeColor={LIVE_ON_COLOR}
								disabled={!isLiveMode || !cloudflaredInstalled}
								busy={tunnelStatus === 'starting'}
								ariaLabel="Cloudflare Tunnel"
								title={
									cloudflaredInstalled === false
										? 'cloudflared is not installed'
										: !isLiveMode
											? 'Turn on the web interface first'
											: tunnelStatus === 'connected'
												? 'Turn off the tunnel'
												: 'Turn on the tunnel'
								}
							/>
						}
					>
						{tunnelStatus === 'starting' && (
							<div
								className="mt-2 flex items-center gap-1.5 text-xs"
								style={{ color: theme.colors.success }}
								role="status"
							>
								<Spinner size={12} decorative />
								Starting tunnel… (can take up to 30s)
							</div>
						)}
						{tunnelStatus === 'error' && tunnelError && (
							<div
								role="alert"
								className="mt-2 text-xs select-text"
								style={{ color: theme.colors.error }}
							>
								{tunnelError}
							</div>
						)}
						{cloudflaredInstalled === false && (
							<div
								className="mt-2 p-2.5 rounded text-xs space-y-1"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textDim,
								}}
							>
								<div style={{ color: theme.colors.warning }}>Install cloudflared first:</div>
								<div className="font-mono select-text" style={{ color: theme.colors.textMain }}>
									brew install cloudflared
								</div>
								<button
									type="button"
									onClick={() => openUrl(CLOUDFLARED_DOWNLOADS_URL)}
									className="hover:underline whitespace-nowrap focus-ring rounded"
									style={{ color: theme.colors.accent }}
								>
									Other platforms
								</button>
							</div>
						)}
					</RemoteControlRow>

					{cloudflaredInstalled !== false && (
						<RemoteAddressRow
							theme={theme}
							namedTunnel={namedTunnel}
							saveNamedTunnel={saveNamedTunnel}
							stableLink={stableLink}
							changeStableLink={changeStableLink}
							persistentWebLink={persistentWebLink}
						/>
					)}
				</Section>

				<Section theme={theme} label="Link">
					<RemoteControlRow
						theme={theme}
						title="Persistent Web Link"
						description={
							persistLocked
								? 'Stable Link requires Persistent Web Link.'
								: namedTunnel
									? 'Same local and remote URL after restarts and updates.'
									: stableLink
										? 'Same local URL and stable link after restarts and updates.'
										: 'Same local URL after restarts and updates.'
						}
						control={
							<ToggleSwitch
								checked={persistentWebLink}
								onChange={(next) => void changePersistentWebLink(next)}
								theme={theme}
								activeColor={LIVE_ON_COLOR}
								disabled={persistLocked}
								busy={persistPending}
								ariaLabel="Persistent Web Link"
								title={
									persistLocked
										? 'Stable Link requires Persistent Web Link'
										: persistentWebLink
											? 'Turn off the persistent link'
											: 'Turn on the persistent link'
								}
							/>
						}
					/>

					{https && (
						<HttpsRow
							theme={theme}
							https={https}
							changeHttps={changeHttps}
							activeColor={LIVE_ON_COLOR}
						/>
					)}

					<RemoteControlRow
						theme={theme}
						title="Custom Port"
						description="For static proxy routes."
						control={
							<ToggleSwitch
								checked={useCustomPort}
								onChange={(next) => {
									setWebInterfaceUseCustomPort(next);
									restartIfLive();
								}}
								theme={theme}
								activeColor={LIVE_ON_COLOR}
								ariaLabel="Custom Port"
								title={useCustomPort ? 'Use a random port' : 'Use a custom port'}
							/>
						}
					>
						{useCustomPort && (
							<PortField
								theme={theme}
								port={customPort}
								onCommit={(port) => {
									setWebInterfaceCustomPort(port);
									restartIfLive();
								}}
								ariaLabel="Custom port number"
								hint={isLiveMode ? 'Press Enter or click away to apply' : 'Port range: 1024-65535'}
							/>
						)}
					</RemoteControlRow>

					<RemoteControlRow
						theme={theme}
						title="Lost Device or Leaked Link"
						description="Cut off every browser, phone and voice device, and replace the link."
						control={
							<ActionButton theme={theme} tone="danger" onClick={confirmDisconnectEveryone}>
								Disconnect Everyone
							</ActionButton>
						}
					/>
				</Section>

				<Section theme={theme} label="Another Maestro">
					<RemoteControlRow
						theme={theme}
						title="Remote Desktop Access"
						description="Let another Maestro control this computer, and link the agents on both."
						control={
							<ActionButton
								theme={theme}
								aria-label="Pair for Remote Desktop Access"
								className="flex items-center gap-1.5"
								onClick={() => {
									onClose();
									useModalStore.getState().openModal('remoteDesktopAccess');
								}}
							>
								<Laptop className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
								Pair
							</ActionButton>
						}
					/>
				</Section>
			</div>
		</Modal>
	);
});
