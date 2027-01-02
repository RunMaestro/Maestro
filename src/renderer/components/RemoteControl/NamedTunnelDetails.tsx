import { memo, useCallback, useState } from 'react';
import { Copy } from 'lucide-react';
import type { Theme } from '../../types';
import type { NamedTunnelSummary } from '../../../shared/liveMode';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { openUrl } from '../../utils/openUrl';
import { ActionButton, ActionRow } from '../RemoteDesktopAccess/parts';
import { FormInput } from '../ui/FormInput';

const CLOUDFLARE_TUNNEL_GUIDE_URL =
	'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/get-started/create-remote-tunnel/';

interface NamedTunnelFormProps {
	theme: Theme;
	namedTunnel: NamedTunnelSummary | null;
	saveNamedTunnel: (input: { hostname: string; tunnel: string }) => Promise<string | null>;
	onClose: () => void;
}

/**
 * The hostname and token form for the user's own Cloudflare tunnel. The owner
 * mounts it each time it opens, so its fields start from the saved tunnel (or
 * empty) and an earlier error never lingers. The token is write-only here: main
 * never sends it back.
 */
export const NamedTunnelForm = memo(function NamedTunnelForm({
	theme,
	namedTunnel,
	saveNamedTunnel,
	onClose,
}: NamedTunnelFormProps) {
	const [hostname, setHostname] = useState(namedTunnel?.hostname ?? '');
	const [tunnel, setTunnel] = useState(namedTunnel?.name ?? '');
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const canSave = !saving && !!hostname.trim() && !!tunnel.trim();

	const save = useCallback(async () => {
		setSaving(true);
		setError(null);
		try {
			const failure = await saveNamedTunnel({ hostname, tunnel });
			if (failure) {
				setError(failure);
			} else {
				onClose();
			}
		} finally {
			setSaving(false);
		}
	}, [saveNamedTunnel, hostname, tunnel, onClose]);

	return (
		<div className="mt-3 space-y-3">
			<FormInput
				theme={theme}
				label="Public hostname"
				value={hostname}
				onChange={setHostname}
				onSubmit={() => void save()}
				submitEnabled={canSave}
				placeholder="maestro.example.com"
				density="compact"
				monospace
				autoFocus
			/>
			<FormInput
				theme={theme}
				label="Tunnel token or tunnel name"
				type="password"
				value={tunnel}
				onChange={setTunnel}
				onSubmit={() => void save()}
				submitEnabled={canSave}
				placeholder={namedTunnel ? 'New token or tunnel name' : 'eyJ... or maestro'}
				helperText="Paste the token from a Cloudflare dashboard tunnel, or the name of one made with cloudflared tunnel create. It is saved on this computer only."
				density="compact"
				monospace
			/>
			{error && (
				<div role="alert" className="text-xs select-text" style={{ color: theme.colors.error }}>
					{error}
				</div>
			)}
			<ActionRow>
				<ActionButton theme={theme} tone="primary" disabled={!canSave} onClick={() => void save()}>
					{saving ? 'Saving…' : 'Save'}
				</ActionButton>
				<ActionButton theme={theme} onClick={onClose}>
					Cancel
				</ActionButton>
				<button
					type="button"
					onClick={() => openUrl(CLOUDFLARE_TUNNEL_GUIDE_URL)}
					className="ml-auto text-xs hover:underline whitespace-nowrap focus-ring rounded"
					style={{ color: theme.colors.accent }}
				>
					How to create one
				</button>
			</ActionRow>
		</div>
	);
});

interface NamedTunnelDetailsProps {
	theme: Theme;
	namedTunnel: NamedTunnelSummary;
	persistentWebLink: boolean;
	onEdit: () => void;
}

/** The saved tunnel behind the Address picker. */
export const NamedTunnelDetails = memo(function NamedTunnelDetails({
	theme,
	namedTunnel,
	persistentWebLink,
	onEdit,
}: NamedTunnelDetailsProps) {
	const { colors } = theme;
	const { service } = namedTunnel;

	return (
		<div
			className="mt-2 p-2.5 rounded text-xs space-y-1.5"
			style={{ backgroundColor: colors.bgActivity, color: colors.textDim }}
		>
			<div className="flex items-center gap-2">
				<span className="font-mono truncate select-text" style={{ color: colors.textMain }}>
					{namedTunnel.hostname}
				</span>
				<button
					type="button"
					onClick={onEdit}
					className="ml-auto hover:underline shrink-0 whitespace-nowrap focus-ring rounded"
					style={{ color: colors.accent }}
				>
					Edit
				</button>
			</div>
			{namedTunnel.kind === 'token' && service && (
				<div className="flex items-center gap-1.5">
					<span className="shrink-0">Cloudflare service:</span>
					<span className="font-mono truncate select-text">{service}</span>
					<button
						type="button"
						onClick={() => {
							void safeClipboardWrite(service).then((ok) => {
								if (ok) flashCopiedToClipboard(undefined, 'Service URL copied');
							});
						}}
						className="p-0.5 rounded hover:bg-white/10 shrink-0 focus-ring"
						title="Copy service URL"
						aria-label="Copy service URL"
					>
						<Copy className="w-3.5 h-3.5" />
					</button>
				</div>
			)}
			{namedTunnel.kind === 'name' && (
				<div>
					Tunnel <span className="font-mono">{namedTunnel.name}</span> (credentials in
					~/.cloudflared)
				</div>
			)}
			{!persistentWebLink && (
				<div style={{ color: colors.warning }}>
					Turn on Persistent Web Link below, or the token in the URL
					{namedTunnel.kind === 'token' ? ' and the port' : ''} change on restart.
				</div>
			)}
		</div>
	);
});
