import { memo } from 'react';
import { Copy, ExternalLink, Radio } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { readableTextOn } from '../../../shared/colorContrast';
import type { TunnelStatus, UrlTab } from '../../hooks/remote/useLiveOverlay';
import type { Theme } from '../../types';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { openUrl } from '../../utils/openUrl';
import { ActionButton } from '../RemoteDesktopAccess/parts';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Spinner } from '../ui/Spinner';

interface RemoteConnectPaneProps {
	theme: Theme;
	/** Null while the web interface is off. */
	localUrl: string | null;
	/** Null until the tunnel has an address. */
	remoteUrl: string | null;
	tunnelStatus: TunnelStatus;
	activeUrlTab: UrlTab;
	setActiveUrlTab: (tab: UrlTab) => void;
	/** Green used for "on" across the modal. */
	activeColor: string;
	switching: boolean;
	onTurnOn: () => void;
}

/** The left half of the Remote Control modal: the address to open, as a QR code and as text. */
export const RemoteConnectPane = memo(function RemoteConnectPane({
	theme,
	localUrl,
	remoteUrl,
	tunnelStatus,
	activeUrlTab,
	setActiveUrlTab,
	activeColor,
	switching,
	onTurnOn,
}: RemoteConnectPaneProps) {
	if (!localUrl) {
		return (
			<div
				className="flex flex-col items-center justify-center gap-3 h-full min-h-[260px] rounded-lg border border-dashed p-4 text-center"
				style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
			>
				<Radio className="w-8 h-8 opacity-60" strokeWidth={1.5} aria-hidden="true" />
				<div className="text-xs">
					The web interface is off. Turn it on to control your agents from a phone, tablet or
					another computer.
				</div>
				<ActionButton theme={theme} tone="primary" disabled={switching} onClick={onTurnOn}>
					{switching ? 'Turning On…' : 'Turn On'}
				</ActionButton>
			</div>
		);
	}

	const remoteReady = tunnelStatus === 'connected' && !!remoteUrl;
	const showingRemote = activeUrlTab === 'remote' && remoteReady;
	const url = showingRemote ? remoteUrl : localUrl;

	return (
		<div className="space-y-4">
			<SegmentedControl
				theme={theme}
				ariaLabel="Which address to show"
				appearance="pills"
				stretch
				activeColor={activeColor}
				value={showingRemote ? 'remote' : 'local'}
				onChange={setActiveUrlTab}
				options={[
					{ value: 'local', label: 'Local', title: 'For devices on your network' },
					{
						value: 'remote',
						label: 'Remote',
						disabled: !remoteReady,
						title: remoteReady ? 'For devices anywhere' : 'Turn on Cloudflare Tunnel first',
					},
				]}
			/>

			<div className="relative p-3 rounded-lg" style={{ backgroundColor: '#FFFFFF' }}>
				<QRCodeSVG
					value={url}
					size={220}
					bgColor="#FFFFFF"
					fgColor="#000000"
					style={{ width: '100%', height: 'auto' }}
				/>
				{tunnelStatus === 'starting' && (
					<div
						className="absolute inset-0 flex flex-col items-center justify-center gap-3 rounded-lg text-xs font-medium"
						style={{ backgroundColor: 'rgba(0,0,0,0.85)', color: '#FFFFFF' }}
					>
						<Spinner size={28} decorative />
						Starting tunnel…
					</div>
				)}
			</div>

			<div
				className="text-xs font-mono truncate text-center select-all"
				style={{ color: readableTextOn(activeColor, [theme.colors.bgSidebar]) }}
				title={url}
				data-testid="remote-control-url"
			>
				{/* "https://" stays on the local address: it is what tells the two apart. */}
				{url.replace(showingRemote ? /^https?:\/\// : /^http:\/\//, '')}
			</div>

			<div className="grid grid-cols-2 gap-2">
				<ActionButton
					theme={theme}
					className="flex items-center justify-center gap-1.5"
					onClick={() => {
						void safeClipboardWrite(url).then((ok) => {
							if (ok)
								flashCopiedToClipboard(
									undefined,
									showingRemote ? 'Remote URL copied' : 'Local URL copied'
								);
						});
					}}
				>
					<Copy className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					Copy
				</ActionButton>
				<ActionButton
					theme={theme}
					tone="primary"
					className="flex items-center justify-center gap-1.5"
					title="Open in Browser"
					onClick={() => openUrl(url)}
				>
					<ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					Open
				</ActionButton>
			</div>
		</div>
	);
});
