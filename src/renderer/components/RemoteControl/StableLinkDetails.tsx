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
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';

interface StableLinkDetailsProps {
	theme: Theme;
	stableLink: StableLinkSummary;
	changeStableLink: (action: StableLinkAction) => Promise<string | null>;
}

/** What the relay is doing for this link, in one line. */
function describePublish(stableLink: StableLinkSummary): {
	text: string;
	tone: 'success' | 'textDim' | 'error';
} {
	if (stableLink.addressPending) return { text: STABLE_LINK_ADDRESS_PENDING_TEXT, tone: 'textDim' };
	const last = stableLink.lastPublish;
	if (!last) return { text: 'runmaestro.ai is updated when the tunnel connects.', tone: 'textDim' };
	if (!last.ok)
		return { text: last.error ?? 'The last update to runmaestro.ai failed.', tone: 'error' };
	if (last.origin) return { text: 'Live: the link forwards to this Maestro.', tone: 'success' };
	return { text: 'The link shows "offline" until the tunnel is on.', tone: 'textDim' };
}

/**
 * The Stable Link behind the Address picker: one fixed address through
 * runmaestro.ai that always finds this Maestro's current quick tunnel. The
 * access key rides in the link's #fragment, which runmaestro.ai never receives;
 * main never sends the write key here.
 */
export const StableLinkDetails = memo(function StableLinkDetails({
	theme,
	stableLink,
	changeStableLink,
}: StableLinkDetailsProps) {
	const [pending, setPending] = useState(false);
	const [confirmingRotate, setConfirmingRotate] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const rotate = useCallback(async () => {
		setPending(true);
		setError(null);
		try {
			setError(await changeStableLink('rotate'));
		} finally {
			setPending(false);
			setConfirmingRotate(false);
		}
	}, [changeStableLink]);

	const { colors } = theme;
	const url = stableLink.url;
	const publish = describePublish(stableLink);
	const blocker = describeStableLinkBlocker(stableLink.blocker);

	return (
		<div
			className="mt-2 p-2.5 rounded text-xs space-y-1.5"
			style={{ backgroundColor: colors.bgActivity, color: colors.textDim }}
		>
			{url ? (
				<div className="flex items-center gap-2">
					<span
						className="font-mono truncate select-text"
						style={{ color: colors.textMain }}
						title={url}
					>
						{url.replace(/^https?:\/\//, '').replace(/#.*$/, '')}
					</span>
					<button
						type="button"
						onClick={() => {
							void safeClipboardWrite(url).then((ok) => {
								if (ok) flashCopiedToClipboard(undefined, 'Stable link copied');
							});
						}}
						className="p-0.5 rounded hover:bg-white/10 shrink-0 focus-ring"
						title="Copy stable link"
						aria-label="Copy stable link"
					>
						<Copy className="w-3.5 h-3.5" />
					</button>
				</div>
			) : (
				<div>Turn the web interface on to see the link.</div>
			)}
			<div style={{ color: colors[publish.tone] }}>{publish.text}</div>
			{blocker && <div style={{ color: colors.warning }}>{blocker}</div>}
			<div>
				On iPad or iPhone: open the link in Safari, tap Share, then Add to Home Screen. Anyone with
				the link can control Maestro, so share it like a password.
			</div>
			<div className="flex items-center justify-end gap-3">
				{confirmingRotate ? (
					<>
						<span className="mr-auto">The old link stops working.</span>
						<button
							type="button"
							onClick={() => void rotate()}
							disabled={pending}
							className="hover:underline disabled:opacity-50 whitespace-nowrap focus-ring rounded"
							style={{ color: colors.error }}
						>
							Replace
						</button>
						<button
							type="button"
							onClick={() => setConfirmingRotate(false)}
							disabled={pending}
							className="hover:underline disabled:opacity-50 whitespace-nowrap focus-ring rounded"
						>
							Cancel
						</button>
					</>
				) : (
					<button
						type="button"
						onClick={() => setConfirmingRotate(true)}
						className="hover:underline whitespace-nowrap focus-ring rounded"
						style={{ color: colors.accent }}
					>
						New link
					</button>
				)}
			</div>
			{error && (
				<div role="alert" className="select-text" style={{ color: colors.error }}>
					{error}
				</div>
			)}
		</div>
	);
});
