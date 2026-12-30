import { useRef, useState, type Ref } from 'react';
import type { RemoteAccessState } from '../../../shared/remoteDesktopAccess';
import type { Theme } from '../../types';
import { ThemedSelect } from '../shared/ThemedSelect';
import { Spinner } from '../ui/Spinner';
import {
	TRANSPORT_HELP,
	TRANSPORT_OPTIONS,
	activeTransport,
	describeAccess,
	type AccessTransport,
} from './accessView';
import { ActionButton, ActionRow, CheckRow, Field, StepHeading, Text } from './parts';
import type { RunRemoteAccessAction } from './useRemoteAccessSession';

interface AccessStepProps {
	theme: Theme;
	state: RemoteAccessState;
	pending: boolean;
	run: RunRemoteAccessAction;
	headingRef: Ref<HTMLHeadingElement>;
	transport: AccessTransport;
	onTransportChange: (transport: AccessTransport) => void;
}

/** Choose how other computers reach this one, and consent to it. */
export function AccessStep({
	theme,
	state,
	pending,
	run,
	headingRef,
	transport,
	onTransportChange,
}: AccessStepProps) {
	const [chosenNetwork, setChosenNetwork] = useState('');
	const [consent, setConsent] = useState(false);
	const [consentMissing, setConsentMissing] = useState(false);
	const consentRef = useRef<HTMLInputElement>(null);

	const { lanInterfaces, lan } = state;
	const network =
		(lan.enabled && lan.interfaceAddress) ||
		(lanInterfaces.some((row) => row.address === chosenNetwork)
			? chosenNetwork
			: (lanInterfaces[0]?.address ?? ''));
	const view = describeAccess(state, transport, !!network);
	const locked = pending || state.enabled || !!activeTransport(state);

	// Consent is to one exposure. It never carries to another transport or network,
	// including one the computer changed by itself. Reset while rendering, not in an
	// effect: an effect leaves a gap where the old consent answers for the new one.
	const exposure = `${transport}:${network}`;
	const [consentExposure, setConsentExposure] = useState(exposure);
	if (consentExposure !== exposure) {
		setConsentExposure(exposure);
		setConsent(false);
		setConsentMissing(false);
	}

	const enable = () => {
		if (!consent) {
			setConsentMissing(true);
			consentRef.current?.focus();
			return;
		}
		if (transport === 'lan') void run('enable-lan', { consent: true, interfaceAddress: network });
		else if (transport === 'cloudflare') void run('enable-cloudflare', { consent: true });
		else void run('enable-direct', { consent: true });
	};

	const unavailable = view.mode === 'unavailable';
	return (
		<div className="space-y-4">
			<StepHeading theme={theme} headingRef={headingRef}>
				{view.heading}
			</StepHeading>
			<Field theme={theme} label="Connection type" htmlFor="remote-access-transport">
				<ThemedSelect
					id="remote-access-transport"
					theme={theme}
					value={transport}
					options={TRANSPORT_OPTIONS}
					onChange={(value) => onTransportChange(value as AccessTransport)}
					disabled={locked}
				/>
			</Field>
			{transport === 'lan' && lanInterfaces.length > 0 && (
				<Field theme={theme} label="Local network" htmlFor="remote-access-network">
					<ThemedSelect
						id="remote-access-network"
						theme={theme}
						value={network}
						options={lanInterfaces.map((row) => ({
							value: row.address,
							label: `${row.name} (${row.address})`,
						}))}
						onChange={setChosenNetwork}
						disabled={pending || lan.enabled}
					/>
				</Field>
			)}
			{TRANSPORT_HELP[transport] && (
				<Text theme={theme} dim>
					{TRANSPORT_HELP[transport]}
				</Text>
			)}
			<div className="space-y-1.5" role="status">
				<div className="flex items-center gap-2">
					{view.mode === 'checking' && <Spinner size={14} color={theme.colors.accent} decorative />}
					<Text theme={theme}>{view.status}</Text>
				</div>
				{view.reason && view.reason !== view.status && (
					<Text theme={theme} dim>
						{view.reason}
					</Text>
				)}
			</div>
			{view.mode === 'off' && (
				<CheckRow
					id="remote-access-consent"
					theme={theme}
					checked={consent}
					inputRef={consentRef}
					onChange={(checked) => {
						setConsent(checked);
						setConsentMissing(false);
					}}
					error={consentMissing ? 'Select the box to turn on access.' : undefined}
				>
					Devices I approve can use my chats, run agents and terminals, and read and change files on
					this computer until I remove them.
				</CheckRow>
			)}
			<ActionRow>
				{view.mode === 'off' && (
					<ActionButton theme={theme} tone="primary" disabled={pending} onClick={enable}>
						{transport === 'cloudflare'
							? 'Turn on access and show invitation'
							: 'Turn on access and continue'}
					</ActionButton>
				)}
				{view.showOpenTailscale && (
					<ActionButton
						theme={theme}
						tone={unavailable ? 'primary' : 'secondary'}
						disabled={pending}
						onClick={() => void run('open-tailscale')}
					>
						Open Tailscale
					</ActionButton>
				)}
				{view.showStartTunnel && (
					<ActionButton
						theme={theme}
						tone="primary"
						disabled={pending || state.cloudflare.starting}
						onClick={() => void run('start-tunnel')}
					>
						{state.cloudflare.starting
							? 'Starting Cloudflare tunnel...'
							: 'Start Cloudflare tunnel'}
					</ActionButton>
				)}
				{view.showInstallCloudflared && (
					<ActionButton
						theme={theme}
						tone="primary"
						disabled={pending}
						onClick={() => void run('open-cloudflared-install')}
					>
						Install cloudflared
					</ActionButton>
				)}
				{view.showCheckAgain && (
					<ActionButton
						theme={theme}
						tone={view.mode === 'blocked' && !view.showStartTunnel ? 'primary' : 'secondary'}
						disabled={pending}
						onClick={() => void run('inspect')}
					>
						Check again
					</ActionButton>
				)}
			</ActionRow>
		</div>
	);
}
