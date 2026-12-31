import type { Ref } from 'react';
import type { RemoteAccessState } from '../../../shared/remoteDesktopAccess';
import type { Theme } from '../../types';
import { Spinner } from '../ui/Spinner';
import { InvitationPanel } from './InvitationPanel';
import { StepHeading, Text } from './parts';
import type { RunRemoteAccessAction } from './useRemoteAccessSession';

interface WaitingStepProps {
	theme: Theme;
	state: RemoteAccessState;
	pending: boolean;
	run: RunRemoteAccessAction;
	headingRef: Ref<HTMLHeadingElement>;
}

/** Access is on, and the next move is on the other computer. */
export function WaitingStep({ theme, state, pending, run, headingRef }: WaitingStepProps) {
	const invited = state.cloudflare.ready;
	return (
		<div className="space-y-4">
			<StepHeading theme={theme} headingRef={headingRef}>
				{invited
					? 'Share this invitation with your other computer'
					: 'Connect from your other computer'}
			</StepHeading>
			{invited ? (
				<>
					<Text theme={theme}>
						Open Maestro Lite on your other computer, choose{' '}
						<strong>Can't find your computer?</strong> then <strong>Use an invitation</strong>, and
						paste this invitation or scan the QR code.
					</Text>
					<InvitationPanel
						theme={theme}
						invitation={state.invitation}
						pending={pending}
						run={run}
						onRenew={() => void run('invite', { name: state.name })}
					/>
					<Text theme={theme} dim>
						Closing this dialog keeps access on while the Cloudflare tunnel runs. Pairing still
						requires a 6-digit code and your approval.
					</Text>
				</>
			) : (
				<>
					<Text theme={theme}>
						Open Maestro Lite on your other computer and choose <strong>{state.name}</strong> to
						send a connection request.
					</Text>
					<Text theme={theme} dim>
						The request will appear here. Keep Maestro running.
					</Text>
				</>
			)}
			<div className="flex items-center gap-2" role="status">
				<Spinner size={14} color={theme.colors.accent} decorative />
				<Text theme={theme} dim>
					Waiting for your other computer...
				</Text>
			</div>
		</div>
	);
}
