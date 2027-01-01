import type { Ref } from 'react';
import type { LocalPairingRequest } from '../../../shared/remoteDesktopAccess';
import type { Theme } from '../../types';
import { MiniBadge } from '../ui/MiniBadge';
import { describeRequest, expiryCountdown } from './accessView';
import { ActionButton, ActionRow, Notice, StepHeading, Text } from './parts';
import type { RunRemoteAccessAction } from './useRemoteAccessSession';

interface RequestStepProps {
	theme: Theme;
	request: LocalPairingRequest;
	pending: boolean;
	run: RunRemoteAccessAction;
	headingRef: Ref<HTMLHeadingElement>;
	/** Leave a request that ended without pairing. */
	onDismiss: () => void;
	onDone: () => void;
}

/** One device's pairing request, from the first ask to the final consent. */
export function RequestStep({
	theme,
	request,
	pending,
	run,
	headingRef,
	onDismiss,
	onDone,
}: RequestStepProps) {
	const copy = describeRequest(request);
	const { state, pin } = request;
	const act = (action: 'approve' | 'confirm' | 'revoke') =>
		void run(action, { id: request.requestId });
	const decline = (
		<ActionButton theme={theme} disabled={pending} onClick={() => act('revoke')}>
			{state === 'approved' ? 'Cancel' : 'Decline'}
		</ActionButton>
	);

	return (
		<article className="space-y-3" aria-label={copy.title}>
			{request.purpose === 'federation' && <MiniBadge theme={theme} label="Federation" />}
			<StepHeading theme={theme} headingRef={headingRef}>
				{copy.title}
			</StepHeading>
			{copy.lines.map((line) => (
				<Text key={line} theme={theme}>
					{line}
				</Text>
			))}
			{state === 'pin-issued' && pin && (
				<div
					className="flex justify-center gap-5 py-5 rounded border text-4xl font-bold font-mono tracking-widest select-text"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
				>
					<span className="sr-only">Pairing code: {pin.split('').join(' ')}</span>
					<span aria-hidden="true">{pin.slice(0, 3)}</span>
					<span aria-hidden="true">{pin.slice(3)}</span>
				</div>
			)}
			{copy.risk && (
				<Notice theme={theme} color={theme.colors.warning}>
					{copy.risk}
				</Notice>
			)}
			{copy.note && (
				<Text theme={theme} dim>
					{copy.note}
				</Text>
			)}
			{(state === 'pin-issued' || state === 'awaiting-confirmation') && (
				<Text theme={theme} dim>
					{expiryCountdown(request.expiresAt, Date.now())}
				</Text>
			)}
			<ActionRow>
				{state === 'awaiting-host' && (
					<>
						<ActionButton
							theme={theme}
							tone="primary"
							disabled={pending}
							onClick={() => act('approve')}
						>
							Show code
						</ActionButton>
						{decline}
					</>
				)}
				{state === 'awaiting-confirmation' && (
					<>
						<ActionButton
							theme={theme}
							tone="primary"
							disabled={pending}
							onClick={() => act('confirm')}
						>
							{request.purpose === 'federation'
								? 'Link Federation station'
								: 'Pair device and allow control'}
						</ActionButton>
						{decline}
					</>
				)}
				{(state === 'pin-issued' || state === 'approved') && decline}
				{state === 'paired' && (
					<ActionButton theme={theme} tone="primary" onClick={onDone}>
						Done
					</ActionButton>
				)}
				{(state === 'expired' || state === 'locked' || state === 'cancelled') && (
					<ActionButton theme={theme} tone="primary" onClick={onDismiss}>
						Back
					</ActionButton>
				)}
			</ActionRow>
		</article>
	);
}
