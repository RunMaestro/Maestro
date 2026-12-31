import type { Ref } from 'react';
import type { RemoteAccessState } from '../../../shared/remoteDesktopAccess';
import { openConfirmModal } from '../../stores/modalStore';
import type { Theme } from '../../types';
import { ActionButton, ActionRow, StepHeading, Text } from './parts';
import type { RunRemoteAccessAction } from './useRemoteAccessSession';

interface UpdatesPageProps {
	theme: Theme;
	state: RemoteAccessState;
	pending: boolean;
	run: RunRemoteAccessAction;
	headingRef: Ref<HTMLHeadingElement>;
}

/** Update this computer, for when an older Lite reports a version mismatch. */
export function UpdatesPage({ theme, state, pending, run, headingRef }: UpdatesPageProps) {
	const { updateStatus } = state;
	return (
		<div className="space-y-4">
			<StepHeading theme={theme} headingRef={headingRef}>
				Maestro updates
			</StepHeading>
			<Text theme={theme} dim role="status">
				{updateStatus?.message ??
					'Updated Maestro Lite builds load the latest interface from this computer and keep working across Maestro versions unless the pairing protocol changes. If an older Lite install reports a version mismatch, update Lite once. Nothing installs without your confirmation.'}
			</Text>
			<ActionRow>
				<ActionButton theme={theme} disabled={pending} onClick={() => void run('update-check')}>
					Check for updates
				</ActionButton>
				{updateStatus?.status === 'available' && (
					<ActionButton
						theme={theme}
						tone="primary"
						disabled={pending}
						onClick={() => void run('update-download')}
					>
						Download update
					</ActionButton>
				)}
				{updateStatus?.status === 'downloaded' && (
					<ActionButton
						theme={theme}
						tone="primary"
						disabled={pending}
						onClick={() =>
							openConfirmModal(
								'Restart Maestro to install the update? Running agents, terminals and automations on this computer stop, and connected devices disconnect. Other computers are not updated.',
								() => void run('update-install')
							)
						}
					>
						Restart and install
					</ActionButton>
				)}
			</ActionRow>
		</div>
	);
}
