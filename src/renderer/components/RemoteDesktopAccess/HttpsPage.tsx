import { useState, type Ref } from 'react';
import type { RemoteAccessState } from '../../../shared/remoteDesktopAccess';
import type { Theme } from '../../types';
import { ThemedSelect } from '../shared/ThemedSelect';
import { FormInput } from '../ui/FormInput';
import { activeTransport, clockTime, isAttendedHttpsOn } from './accessView';
import { InvitationPanel } from './InvitationPanel';
import { ActionButton, ActionRow, CheckRow, Field, StepHeading, Text } from './parts';
import type { RunRemoteAccessAction } from './useRemoteAccessSession';

interface HttpsPageProps {
	theme: Theme;
	state: RemoteAccessState;
	pending: boolean;
	run: RunRemoteAccessAction;
	headingRef: Ref<HTMLHeadingElement>;
}

/** Temporary access over an HTTPS address this computer already has. */
export function HttpsPage({ theme, state, pending, run, headingRef }: HttpsPageProps) {
	const [name, setName] = useState(state.name);
	const on = isAttendedHttpsOn(state);
	return (
		<div className="space-y-4">
			<StepHeading theme={theme} headingRef={headingRef}>
				Connect over HTTPS
			</StepHeading>
			<Text theme={theme}>Use an HTTPS address this computer already has.</Text>
			{on ? (
				<>
					{state.expiresAt && (
						<Text theme={theme}>
							HTTPS access is on until {clockTime(state.expiresAt)}, or until you close this dialog.
						</Text>
					)}
					<ActionRow>
						<ActionButton
							theme={theme}
							tone={state.invitation ? 'secondary' : 'primary'}
							disabled={pending}
							onClick={() => void run('invite', { name })}
						>
							{state.invitation ? 'New invitation' : 'Create invitation'}
						</ActionButton>
						<ActionButton theme={theme} disabled={pending} onClick={() => void run('stop')}>
							Stop HTTPS access
						</ActionButton>
					</ActionRow>
					{state.invitation && (
						<>
							<InvitationPanel
								theme={theme}
								invitation={state.invitation}
								pending={pending}
								run={run}
							/>
							<Text theme={theme} dim>
								Paste this invitation in Lite on the other computer. Pairing still requires a code
								and your approval.
							</Text>
						</>
					)}
				</>
			) : (
				<HttpsForm
					theme={theme}
					state={state}
					pending={pending}
					run={run}
					name={name}
					onNameChange={setName}
				/>
			)}
		</div>
	);
}

interface HttpsFormProps extends Omit<HttpsPageProps, 'headingRef'> {
	name: string;
	onNameChange: (name: string) => void;
}

function HttpsForm({ theme, state, pending, run, name, onNameChange }: HttpsFormProps) {
	const [endpoint, setEndpoint] = useState('');
	const [advanced, setAdvanced] = useState(false);
	const [address, setAddress] = useState('');
	const [announce, setAnnounce] = useState(false);
	const [network, setNetwork] = useState('');
	const [consent, setConsent] = useState(false);
	const blocked = !!activeTransport(state);
	const chosenEndpoint = advanced ? address.trim() : endpoint;
	const ready = consent && !!chosenEndpoint && !!name.trim() && (!announce || !!network);

	const submit = () => {
		if (!ready || blocked || pending) return;
		void run('enable', {
			name,
			endpoint: chosenEndpoint,
			advanced,
			consent,
			lan: announce,
			interfaceAddress: network,
		});
	};

	return (
		<>
			{blocked && (
				<Text theme={theme} dim>
					Turn off Tailscale, LAN, or Cloudflare Tunnel access in Manage access first to use another
					HTTPS address.
				</Text>
			)}
			<FormInput
				theme={theme}
				label="Name shown on other devices"
				value={name}
				onChange={(value) => onNameChange(value.slice(0, 64))}
				onSubmit={submit}
				heightClass="py-2"
				className="text-sm"
			/>
			{!advanced && (
				<Field theme={theme} label="HTTPS address" htmlFor="remote-access-endpoint">
					<ThemedSelect
						id="remote-access-endpoint"
						theme={theme}
						value={endpoint}
						options={[
							{
								value: '',
								label: state.endpoints.length
									? 'Choose one'
									: 'None found. Enter a different address below.',
							},
							...state.endpoints.map((value) => ({ value, label: value })),
						]}
						onChange={setEndpoint}
					/>
				</Field>
			)}
			<CheckRow id="remote-access-advanced" theme={theme} checked={advanced} onChange={setAdvanced}>
				Enter a different HTTPS address
			</CheckRow>
			{advanced && (
				<FormInput
					theme={theme}
					label="Different HTTPS address"
					type="url"
					value={address}
					onChange={setAddress}
					onSubmit={submit}
					placeholder="https://maestro.example.com"
					autoFocus
					heightClass="py-2"
					className="text-sm"
				/>
			)}
			<CheckRow id="remote-access-lan" theme={theme} checked={announce} onChange={setAnnounce}>
				Also announce this computer on the local network
			</CheckRow>
			{announce && (
				<Field theme={theme} label="Local network" htmlFor="remote-access-interface">
					<ThemedSelect
						id="remote-access-interface"
						theme={theme}
						value={network}
						options={[
							{
								value: '',
								label: state.interfaces.length ? 'Choose one' : 'No local network found',
							},
							...state.interfaces.map((row) => ({
								value: row.address,
								label: `${row.name} (${row.address})`,
							})),
						]}
						onChange={setNetwork}
					/>
					<div className="mt-2">
						<Text theme={theme} dim>
							Uses multicast DNS on UDP port 5353.
						</Text>
					</div>
				</Field>
			)}
			<CheckRow
				id="remote-access-https-consent"
				theme={theme}
				checked={consent}
				onChange={setConsent}
			>
				Devices I approve can use my chats, run agents and terminals, and read and change files
				until I remove them. HTTPS access stops after 8 hours or when I close this dialog.
			</CheckRow>
			<ActionRow>
				<ActionButton
					theme={theme}
					tone="primary"
					disabled={!ready || blocked || pending}
					onClick={submit}
				>
					Turn on HTTPS access
				</ActionButton>
			</ActionRow>
		</>
	);
}
