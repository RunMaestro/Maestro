import { memo, useCallback, useState } from 'react';
import { Copy } from 'lucide-react';
import type { Theme } from '../../types';
import type { NamedTunnelSummary } from '../../../shared/liveMode';
import { safeClipboardWrite } from '../../utils/clipboard';
import { openUrl } from '../../utils/openUrl';

const CLOUDFLARE_TUNNEL_GUIDE_URL =
	'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/get-started/create-remote-tunnel/';

interface NamedTunnelSectionProps {
	theme: Theme;
	namedTunnel: NamedTunnelSummary | null;
	saveNamedTunnel: (input: { hostname: string; tunnel: string } | null) => Promise<string | null>;
	persistentWebLink: boolean;
	setCopyFlash: (msg: string | null) => void;
}

/**
 * Remote Control's "your own domain" setting: the user's own Cloudflare tunnel,
 * so the remote URL survives restarts instead of changing with every quick
 * tunnel. The token is write-only here; main never sends it back.
 */
export const NamedTunnelSection = memo(function NamedTunnelSection({
	theme,
	namedTunnel,
	saveNamedTunnel,
	persistentWebLink,
	setCopyFlash,
}: NamedTunnelSectionProps) {
	const [editing, setEditing] = useState(false);
	const [hostname, setHostname] = useState('');
	const [tunnel, setTunnel] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	const startEditing = useCallback(() => {
		setHostname(namedTunnel?.hostname ?? '');
		setTunnel(namedTunnel?.name ?? '');
		setError(null);
		setEditing(true);
	}, [namedTunnel]);

	const save = useCallback(
		async (input: { hostname: string; tunnel: string } | null) => {
			setSaving(true);
			setError(null);
			try {
				const failure = await saveNamedTunnel(input);
				if (failure) {
					setError(failure);
				} else {
					setEditing(false);
					setTunnel('');
				}
			} finally {
				setSaving(false);
			}
		},
		[saveNamedTunnel]
	);

	const inputStyle = {
		backgroundColor: theme.colors.bgActivity,
		borderColor: theme.colors.border,
		color: theme.colors.textMain,
	};
	const dimStyle = { color: theme.colors.textDim, opacity: 0.7 };

	if (editing) {
		return (
			<form
				className="mt-2 space-y-1.5"
				onSubmit={(e) => {
					e.preventDefault();
					void save({ hostname, tunnel });
				}}
				onKeyDown={(e) => {
					// Arrow keys move the caret here, not the Local/Remote pill.
					e.stopPropagation();
				}}
			>
				<input
					type="text"
					value={hostname}
					onChange={(e) => setHostname(e.target.value)}
					placeholder="maestro.example.com"
					aria-label="Public hostname"
					autoFocus
					spellCheck={false}
					className="w-full px-2 py-1 text-xs-plus font-mono rounded border outline-none"
					style={inputStyle}
				/>
				<input
					type="password"
					value={tunnel}
					onChange={(e) => setTunnel(e.target.value)}
					placeholder={namedTunnel ? 'New token or tunnel name' : 'Tunnel token or tunnel name'}
					aria-label="Tunnel token or tunnel name"
					autoComplete="off"
					spellCheck={false}
					className="w-full px-2 py-1 text-xs-plus font-mono rounded border outline-none"
					style={inputStyle}
				/>
				<div className="text-3xs leading-snug" style={dimStyle}>
					Paste the token from a Cloudflare dashboard tunnel, or the name of one made with{' '}
					<span className="font-mono">cloudflared tunnel create</span>. Saved on this Mac only.
				</div>
				{error && <div className="text-2xs text-red-400">{error}</div>}
				<div className="flex items-center gap-2 pt-0.5">
					<button
						type="submit"
						disabled={saving || !hostname.trim() || !tunnel.trim()}
						className="px-2 py-0.5 rounded text-2xs font-medium text-white bg-green-600 hover:bg-green-500 disabled:opacity-50"
					>
						{saving ? 'Saving…' : 'Save'}
					</button>
					<button
						type="button"
						onClick={() => setEditing(false)}
						className="px-2 py-0.5 rounded text-2xs hover:underline"
						style={{ color: theme.colors.textDim }}
					>
						Cancel
					</button>
					<button
						type="button"
						onClick={() => openUrl(CLOUDFLARE_TUNNEL_GUIDE_URL)}
						className="ml-auto text-2xs text-blue-400 hover:underline"
					>
						How to create one →
					</button>
				</div>
			</form>
		);
	}

	if (!namedTunnel) {
		return (
			<div className="mt-2 text-3xs">
				<span style={dimStyle}>Quick tunnel: a new address every start. </span>
				<button type="button" onClick={startEditing} className="text-blue-400 hover:underline">
					Use your own domain
				</button>
			</div>
		);
	}

	return (
		<div
			className="mt-2 p-2 rounded text-2xs space-y-1"
			style={{ backgroundColor: theme.colors.bgActivity }}
		>
			<div className="flex items-center gap-2">
				<span className="font-mono truncate select-text" style={{ color: theme.colors.textMain }}>
					{namedTunnel.hostname}
				</span>
				<button
					type="button"
					onClick={startEditing}
					className="ml-auto text-blue-400 hover:underline shrink-0"
				>
					Edit
				</button>
				<button
					type="button"
					onClick={() => void save(null)}
					disabled={saving}
					className="hover:underline shrink-0 disabled:opacity-50"
					style={{ color: theme.colors.textDim }}
				>
					Remove
				</button>
			</div>
			{namedTunnel.kind === 'token' && namedTunnel.service && (
				<div className="flex items-center gap-1 text-3xs" style={dimStyle}>
					<span>Cloudflare service:</span>
					<span className="font-mono select-text">{namedTunnel.service}</span>
					<button
						type="button"
						onClick={() => {
							void safeClipboardWrite(namedTunnel.service ?? '').then((ok) => {
								if (ok) setCopyFlash('Service URL copied!');
							});
						}}
						className="p-0.5 rounded hover:bg-white/10"
						title="Copy service URL"
						aria-label="Copy service URL"
					>
						<Copy className="w-3 h-3" />
					</button>
				</div>
			)}
			{namedTunnel.kind === 'name' && (
				<div className="text-3xs" style={dimStyle}>
					Tunnel <span className="font-mono">{namedTunnel.name}</span> (credentials in
					~/.cloudflared)
				</div>
			)}
			{!persistentWebLink && (
				<div className="text-3xs text-yellow-500">
					Turn on Persistent Web Link below, or the token in the URL
					{namedTunnel.kind === 'token' ? ' and the port' : ''} change on restart.
				</div>
			)}
			{error && <div className="text-2xs text-red-400">{error}</div>}
		</div>
	);
});
