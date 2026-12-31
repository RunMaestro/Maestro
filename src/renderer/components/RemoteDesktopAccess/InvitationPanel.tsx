import { Check, Copy } from 'lucide-react';
import type { RemoteAccessInvitation } from '../../../shared/remoteDesktopAccess';
import { useCopiedFeedback } from '../../hooks/ui/useCopiedFeedback';
import type { Theme } from '../../types';
import { clockTime } from './accessView';
import { ActionButton, ActionRow, Field, Text } from './parts';
import type { RunRemoteAccessAction } from './useRemoteAccessSession';

interface InvitationPanelProps {
	theme: Theme;
	invitation?: RemoteAccessInvitation;
	pending: boolean;
	run: RunRemoteAccessAction;
	/** Issue a fresh invitation. Omit where another control already does. */
	onRenew?: () => void;
}

/** An invitation as text to paste and as a code to scan. */
export function InvitationPanel({
	theme,
	invitation,
	pending,
	run,
	onRenew,
}: InvitationPanelProps) {
	const { copied, runCopy } = useCopiedFeedback();
	return (
		<div className="space-y-3">
			<Field theme={theme} label="Invitation for Maestro Lite" htmlFor="remote-access-invitation">
				<textarea
					id="remote-access-invitation"
					readOnly
					rows={3}
					value={invitation?.text ?? ''}
					aria-describedby="remote-access-invitation-expiry"
					onFocus={(event) => event.target.select()}
					className="w-full p-3 rounded border bg-transparent outline-none text-xs font-mono select-text resize-none"
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				/>
			</Field>
			{invitation && (
				<img
					src={invitation.qr}
					alt="QR code for the invitation"
					data-no-image-menu
					className="w-40 h-40 rounded mx-auto"
				/>
			)}
			<Text theme={theme} dim id="remote-access-invitation-expiry">
				{invitation
					? `Expires at ${clockTime(invitation.expiresAt)}.`
					: 'Invitation expired. Choose New invitation to create a fresh one.'}
			</Text>
			<ActionRow>
				<ActionButton
					theme={theme}
					tone="primary"
					disabled={pending || !invitation}
					onClick={() => void runCopy(() => run('copy-invitation'))}
				>
					<span className="inline-flex items-center gap-1.5">
						{copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
						{copied ? 'Copied' : 'Copy invitation'}
					</span>
				</ActionButton>
				{onRenew && (
					<ActionButton theme={theme} disabled={pending} onClick={onRenew}>
						New invitation
					</ActionButton>
				)}
			</ActionRow>
		</div>
	);
}
