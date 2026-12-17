import { memo, useCallback, useState } from 'react';
import { Copy } from 'lucide-react';
import type { Theme } from '../../types';
import {
	describeStableLinkBlocker,
	STABLE_LINK_ADDRESS_PENDING_TEXT,
	type StableLinkAction,
	type StableLinkSummary,
} from '../../../shared/stableLink';
import { safeClipboardWrite } from '../../utils/clipboard';
import { ToggleSwitch } from '../ui/ToggleSwitch';

interface StableLinkSectionProps {
	theme: Theme;
	stableLink: StableLinkSummary | null;
	changeStableLink: (action: StableLinkAction) => Promise<string | null>;
	/** Green used for "on" across the LIVE panel. */
	activeColor: string;
	setCopyFlash: (msg: string | null) => void;
}

/** What the relay is doing for this link, in one line. */
function describePublish(stableLink: StableLinkSummary): {
	text: string;
	tone: 'ok' | 'dim' | 'error';
} {
	if (stableLink.addressPending) return { text: STABLE_LINK_ADDRESS_PENDING_TEXT, tone: 'dim' };
	const last = stableLink.lastPublish;
	if (!last) return { text: 'runmaestro.ai is updated when Remote Control connects.', tone: 'dim' };
	if (!last.ok)
		return { text: last.error ?? 'The last update to runmaestro.ai failed.', tone: 'error' };
	if (last.origin) return { text: 'Live: the link forwards to this Maestro.', tone: 'ok' };
	return { text: 'The link shows "offline" until Remote Control is on.', tone: 'dim' };
}

/**
 * The LIVE panel's Stable Link setting: one fixed address through runmaestro.ai
 * that always finds this Maestro's current quick tunnel. Free and needs no
 * account. The access key rides in the link's #fragment, which runmaestro.ai
 * never receives; main never sends the write key here.
 */
export const StableLinkSection = memo(function StableLinkSection({
	theme,
	stableLink,
	changeStableLink,
	activeColor,
	setCopyFlash,
}: StableLinkSectionProps) {
	const [pending, setPending] = useState(false);
	const [confirmingRotate, setConfirmingRotate] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const run = useCallback(
		async (action: StableLinkAction) => {
			setPending(true);
			setError(null);
			try {
				setError(await changeStableLink(action));
			} finally {
				setPending(false);
				setConfirmingRotate(false);
			}
		},
		[changeStableLink]
	);

	const dimStyle = { color: theme.colors.textDim, opacity: 0.7 };
	const publish = stableLink ? describePublish(stableLink) : null;
	const blocker = stableLink ? describeStableLinkBlocker(stableLink.blocker) : null;

	return (
		<div className="p-3 border-b" style={{ borderColor: theme.colors.border }}>
			<div className="flex items-center justify-between gap-2">
				<div>
					<div className="text-2xs uppercase font-bold" style={{ color: theme.colors.textDim }}>
						Stable Link
					</div>
					<div className="text-3xs mt-0.5" style={dimStyle}>
						One remote address that survives restarts. Free, no account: runmaestro.ai forwards to
						the current tunnel and never sees your access key.
					</div>
				</div>
				<ToggleSwitch
					checked={!!stableLink}
					onChange={() => void run(stableLink ? 'off' : 'on')}
					theme={theme}
					activeColor={activeColor}
					busy={pending}
					ariaLabel="Stable Link"
					title={stableLink ? 'Turn off the stable link' : 'Turn on the stable link'}
				/>
			</div>

			{stableLink && (
				<div
					className="mt-2 p-2 rounded text-2xs space-y-1"
					style={{ backgroundColor: theme.colors.bgActivity }}
				>
					{stableLink.url ? (
						<div className="flex items-center gap-2">
							<span
								className="font-mono truncate select-text"
								style={{ color: theme.colors.textMain }}
								title={stableLink.url}
							>
								{stableLink.url.replace(/^https?:\/\//, '').replace(/#.*$/, '')}
							</span>
							<button
								type="button"
								onClick={() => {
									void safeClipboardWrite(stableLink.url ?? '').then((ok) => {
										if (ok) setCopyFlash('Stable link copied!');
									});
								}}
								className="p-0.5 rounded hover:bg-white/10 shrink-0"
								title="Copy stable link"
								aria-label="Copy stable link"
							>
								<Copy className="w-3 h-3" style={{ color: theme.colors.textDim }} />
							</button>
						</div>
					) : (
						<div className="text-3xs" style={dimStyle}>
							Turn the web interface on to see the link.
						</div>
					)}
					{publish && (
						<div
							className={`text-3xs ${
								publish.tone === 'ok'
									? 'text-green-400'
									: publish.tone === 'error'
										? 'text-red-400'
										: ''
							}`}
							style={publish.tone === 'dim' ? dimStyle : undefined}
						>
							{publish.text}
						</div>
					)}
					{blocker && <div className="text-3xs text-yellow-500">{blocker}</div>}
					<div className="text-3xs leading-snug" style={dimStyle}>
						On iPad or iPhone: open the link in Safari, tap Share, then Add to Home Screen. Anyone
						with the link can control Maestro, so share it like a password.
					</div>
					<div className="flex items-center gap-2 pt-0.5">
						{confirmingRotate ? (
							<>
								<span className="text-3xs" style={dimStyle}>
									The old link stops working.
								</span>
								<button
									type="button"
									onClick={() => void run('rotate')}
									disabled={pending}
									className="ml-auto text-2xs text-red-400 hover:underline disabled:opacity-50"
								>
									Replace
								</button>
								<button
									type="button"
									onClick={() => setConfirmingRotate(false)}
									className="text-2xs hover:underline"
									style={{ color: theme.colors.textDim }}
								>
									Cancel
								</button>
							</>
						) : (
							<button
								type="button"
								onClick={() => setConfirmingRotate(true)}
								disabled={pending}
								className="ml-auto text-2xs text-blue-400 hover:underline disabled:opacity-50"
							>
								New link
							</button>
						)}
					</div>
				</div>
			)}
			{error && <div className="mt-2 text-2xs text-red-400">{error}</div>}
		</div>
	);
});
