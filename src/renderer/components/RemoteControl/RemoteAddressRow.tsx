import { memo, useCallback, useState } from 'react';
import type { Theme } from '../../types';
import type { UseLiveOverlayReturn } from '../../hooks/remote/useLiveOverlay';
import { ActionButton, ActionRow } from '../RemoteDesktopAccess/parts';
import { ThemedSelect } from '../shared/ThemedSelect';
import { NamedTunnelDetails, NamedTunnelForm } from './NamedTunnelDetails';
import { RemoteControlRow } from './RemoteControlRow';
import { StableLinkDetails } from './StableLinkDetails';

/** Where the remote address comes from. */
type AddressMode = 'temporary' | 'stable' | 'domain';

const MODE_DESCRIPTIONS: Record<AddressMode, string> = {
	temporary: 'A new address each time the tunnel starts.',
	stable: 'Survives restarts. Free, no account: runmaestro.ai forwards to the current tunnel.',
	domain: 'Your own Cloudflare tunnel, always at the same address.',
};

interface RemoteAddressRowProps extends Pick<
	UseLiveOverlayReturn,
	'namedTunnel' | 'saveNamedTunnel' | 'stableLink' | 'changeStableLink'
> {
	theme: Theme;
	persistentWebLink: boolean;
}

/**
 * Picks the remote address. Main stores a named tunnel and a stable link
 * separately, and the named tunnel wins while both are saved, so the picker
 * shows one choice and applies it to both.
 *
 * Leaving a fixed address destroys it: main forgets the tunnel token, and the
 * relay forgets the link. Neither comes back, so that choice is confirmed first.
 */
export const RemoteAddressRow = memo(function RemoteAddressRow({
	theme,
	namedTunnel,
	saveNamedTunnel,
	stableLink,
	changeStableLink,
	persistentWebLink,
}: RemoteAddressRowProps) {
	const mode: AddressMode = namedTunnel ? 'domain' : stableLink ? 'stable' : 'temporary';
	/** Chosen but not applied yet: the domain form is open, or a confirmation is up. */
	const [draft, setDraft] = useState<AddressMode | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const closeDraft = useCallback(() => setDraft(null), []);

	const run = useCallback(async (change: () => Promise<string | null>) => {
		setPending(true);
		setError(null);
		try {
			setError(await change());
		} finally {
			setPending(false);
			setDraft(null);
		}
	}, []);

	const apply = (next: 'temporary' | 'stable') =>
		run(async () => {
			if (namedTunnel) {
				const failure = await saveNamedTunnel(null);
				if (failure) return failure;
			}
			if (next === 'stable') return stableLink ? null : changeStableLink('on');
			return stableLink ? changeStableLink('off') : null;
		});

	const choose = (value: string) => {
		const next = value as AddressMode;
		setError(null);
		if (next === mode) setDraft(null);
		else if (next !== 'domain' && mode === 'temporary') void apply(next);
		else setDraft(next);
	};

	const confirming = draft === 'temporary' || draft === 'stable' ? draft : null;
	const losses = [
		namedTunnel && 'This forgets your domain and its tunnel token.',
		confirming === 'temporary' &&
			stableLink &&
			'Your stable link stops working for good: a new one gets a different address.',
	].filter(Boolean);

	return (
		<RemoteControlRow
			theme={theme}
			title="Address"
			description={MODE_DESCRIPTIONS[draft ?? mode]}
			control={
				<ThemedSelect
					theme={theme}
					aria-label="Remote address"
					value={draft ?? mode}
					onChange={choose}
					disabled={pending}
					style={{ width: 180 }}
					options={[
						{ value: 'temporary', label: 'Temporary' },
						{ value: 'stable', label: 'Stable Link' },
						{ value: 'domain', label: namedTunnel?.hostname ?? 'Your Domain' },
					]}
				/>
			}
		>
			{confirming && (
				<div className="mt-3 space-y-2.5">
					<div className="text-xs" style={{ color: theme.colors.warning }}>
						{losses.join(' ')}
					</div>
					<ActionRow>
						<ActionButton
							theme={theme}
							tone="danger"
							disabled={pending}
							onClick={() => void apply(confirming)}
						>
							{pending ? 'Switching…' : 'Switch Address'}
						</ActionButton>
						<ActionButton theme={theme} disabled={pending} onClick={closeDraft}>
							Cancel
						</ActionButton>
					</ActionRow>
				</div>
			)}
			{draft === 'domain' && (
				<NamedTunnelForm
					theme={theme}
					namedTunnel={namedTunnel}
					saveNamedTunnel={saveNamedTunnel}
					onClose={closeDraft}
				/>
			)}
			{!draft && namedTunnel && (
				<NamedTunnelDetails
					theme={theme}
					namedTunnel={namedTunnel}
					persistentWebLink={persistentWebLink}
					onEdit={() => setDraft('domain')}
				/>
			)}
			{!draft && namedTunnel && stableLink && (
				<div
					className="mt-2 flex items-center justify-between gap-3 text-xs"
					style={{ color: theme.colors.textDim }}
				>
					<span>Your stable link is still saved, and shows Maestro as offline.</span>
					<button
						type="button"
						disabled={pending}
						onClick={() => void run(() => changeStableLink('off'))}
						className="hover:underline whitespace-nowrap shrink-0 disabled:opacity-50 focus-ring rounded"
						style={{ color: theme.colors.error }}
					>
						Forget It
					</button>
				</div>
			)}
			{!draft && mode === 'stable' && stableLink && (
				<StableLinkDetails
					theme={theme}
					stableLink={stableLink}
					changeStableLink={changeStableLink}
				/>
			)}
			{error && (
				<div
					role="alert"
					className="mt-2 text-xs select-text"
					style={{ color: theme.colors.error }}
				>
					{error}
				</div>
			)}
		</RemoteControlRow>
	);
});
