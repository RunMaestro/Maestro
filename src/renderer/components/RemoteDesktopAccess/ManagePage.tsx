import { useEffect, useRef, type ComponentProps, type Ref } from 'react';
import { AGENT_LINK_STATUS_TEXT, type AgentLinkSummary } from '../../../shared/agentLinks';
import type { RemoteAccessDevice, RemoteAccessState } from '../../../shared/remoteDesktopAccess';
import type { Theme } from '../../types';
import { RemoteControlRow } from '../RemoteControl/RemoteControlRow';
import { MiniBadge } from '../ui/MiniBadge';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import {
	TRANSPORT_ACCESS_LABEL,
	activeTransport,
	describeAccess,
	type AccessTransport,
} from './accessView';
import { ActionButton, ActionRow, StepHeading, Text } from './parts';
import type { RunRemoteAccessAction } from './useRemoteAccessSession';

const TURN_OFF: Record<
	AccessTransport,
	{ action: 'disable-direct' | 'disable-lan' | 'disable-cloudflare'; label: string }
> = {
	tailscale: { action: 'disable-direct', label: 'Turn off Tailscale access' },
	lan: { action: 'disable-lan', label: 'Turn off LAN access' },
	cloudflare: { action: 'disable-cloudflare', label: 'Turn off Cloudflare access' },
};

interface ManagePageProps {
	theme: Theme;
	state: RemoteAccessState;
	pending: boolean;
	run: RunRemoteAccessAction;
	headingRef: Ref<HTMLHeadingElement>;
	transport: AccessTransport;
	/** The device whose removal waits for a yes. */
	removingId?: string;
	onRemovingChange: (id: string | undefined) => void;
	onOpenHttps: () => void;
	onOpenUpdates: () => void;
}

/** What is on now, who may connect, and the less common settings. */
export function ManagePage({
	theme,
	state,
	pending,
	run,
	headingRef,
	transport,
	removingId,
	onRemovingChange,
	onOpenHttps,
	onOpenUpdates,
}: ManagePageProps) {
	const active = activeTransport(state);
	const { mode } = describeAccess(state, transport, true);
	const badge =
		mode === 'on'
			? { label: 'On', color: theme.colors.success }
			: mode === 'blocked'
				? { label: 'Unavailable', color: theme.colors.warning }
				: { label: 'Off', color: theme.colors.textDim };

	const stations = state.agentLinks.filter((link) => link.pairedAs === 'station');
	const setAgentLink = (id: string, allowed: boolean) =>
		void run('set-agent-link', { id, allowed });

	return (
		<div className="space-y-5">
			<div className="space-y-3">
				<StepHeading theme={theme} headingRef={headingRef}>
					Manage access
				</StepHeading>
				<div className="flex items-center gap-2 text-sm" style={{ color: theme.colors.textMain }}>
					<span>{TRANSPORT_ACCESS_LABEL[transport]}</span>
					<MiniBadge theme={theme} label={badge.label} color={badge.color} />
				</div>
				{mode === 'on' && (
					<Text theme={theme} dim>
						{transport === 'cloudflare'
							? 'Closing this dialog keeps access on while the Cloudflare tunnel runs. Turning it off disconnects devices.'
							: 'Closing this dialog keeps access on. Turning it off disconnects devices.'}
					</Text>
				)}
				{active && (
					<ActionRow>
						<ActionButton
							theme={theme}
							disabled={pending}
							onClick={() => void run(TURN_OFF[active].action)}
						>
							{TURN_OFF[active].label}
						</ActionButton>
					</ActionRow>
				)}
			</div>
			<section
				aria-labelledby="remote-access-devices"
				className="space-y-2 pt-4 border-t"
				style={{ borderColor: theme.colors.border }}
			>
				<h4
					id="remote-access-devices"
					className="text-xs font-bold uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					Paired devices
				</h4>
				{state.devices.length === 0 ? (
					<Text theme={theme} dim>
						No paired devices yet.
					</Text>
				) : (
					<ul className="space-y-1.5">
						{state.devices.map((device) => (
							<DeviceRow
								key={device.id}
								theme={theme}
								device={device}
								agentLink={state.agentLinks.find((link) => link.id === device.id)}
								pending={pending}
								removing={removingId === device.id}
								onAskRemove={() => onRemovingChange(device.id)}
								onKeep={() => onRemovingChange(undefined)}
								onRemove={() => {
									onRemovingChange(undefined);
									void run('revoke-device', { id: device.id });
								}}
								onNetworkAccess={(allowed) =>
									void run('set-network-access', { id: device.id, allowed })
								}
								onAgentLink={(allowed) => setAgentLink(device.id, allowed)}
							/>
						))}
					</ul>
				)}
			</section>
			{stations.length > 0 && (
				<section
					aria-labelledby="remote-access-stations"
					className="space-y-2 pt-4 border-t"
					style={{ borderColor: theme.colors.border }}
				>
					<h4
						id="remote-access-stations"
						className="text-xs font-bold uppercase tracking-wider"
						style={{ color: theme.colors.textDim }}
					>
						Computers this one connects to
					</h4>
					<ul className="space-y-1.5">
						{stations.map((link) => (
							<li
								key={link.id}
								className="px-3 py-2 space-y-2 rounded border"
								style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
							>
								<ComputerName theme={theme} name={link.computer} federation />
								<AgentLinkRow
									theme={theme}
									link={link}
									pending={pending}
									onChange={(allowed) => setAgentLink(link.id, allowed)}
								/>
							</li>
						))}
					</ul>
				</section>
			)}
			<div className="pt-4 border-t" style={{ borderColor: theme.colors.border }}>
				<ActionRow>
					<ActionButton theme={theme} onClick={onOpenHttps}>
						Use an HTTPS connection
					</ActionButton>
					<ActionButton theme={theme} onClick={onOpenUpdates}>
						Maestro updates
					</ActionButton>
				</ActionRow>
			</div>
		</div>
	);
}

function ComputerName({
	theme,
	name,
	federation,
}: {
	theme: Theme;
	name: string;
	federation: boolean;
}) {
	return (
		<div className="flex items-center gap-2">
			<span
				className="text-sm font-medium truncate"
				style={{ color: theme.colors.textMain }}
				title={name}
			>
				{name}
			</span>
			{federation && <MiniBadge theme={theme} label="Federation" />}
		</div>
	);
}

/** One thing this computer's owner allows a linked computer. */
function PermissionRow({ theme, ...row }: ComponentProps<typeof RemoteControlRow>) {
	return (
		<div className="pt-2 border-t" style={{ borderColor: theme.colors.border }}>
			<RemoteControlRow theme={theme} {...row} />
		</div>
	);
}

/** This computer's side of the agent link. The other owner's yes shows here, and only they give it. */
function AgentLinkRow({
	theme,
	link,
	pending,
	onChange,
}: {
	theme: Theme;
	link: AgentLinkSummary;
	pending: boolean;
	onChange: (allowed: boolean) => void;
}) {
	return (
		<PermissionRow
			theme={theme}
			title="Link agents"
			description={AGENT_LINK_STATUS_TEXT[link.status]}
			control={
				<div className="flex items-center gap-2">
					{link.allowed && link.status !== 'on' && (
						<MiniBadge
							theme={theme}
							label={link.status === 'offline' ? 'Offline' : 'Waiting'}
							color={theme.colors.warning}
						/>
					)}
					<ToggleSwitch
						theme={theme}
						checked={link.allowed}
						disabled={pending}
						ariaLabel={`Link agents with ${link.computer}`}
						onChange={onChange}
					/>
				</div>
			}
		/>
	);
}

interface DeviceRowProps {
	theme: Theme;
	device: RemoteAccessDevice;
	agentLink?: AgentLinkSummary;
	pending: boolean;
	removing: boolean;
	onAskRemove: () => void;
	onKeep: () => void;
	onRemove: () => void;
	onNetworkAccess: (allowed: boolean) => void;
	onAgentLink: (allowed: boolean) => void;
}

function DeviceRow({
	theme,
	device,
	agentLink,
	pending,
	removing,
	onAskRemove,
	onKeep,
	onRemove,
	onNetworkAccess,
	onAgentLink,
}: DeviceRowProps) {
	const keepRef = useRef<HTMLButtonElement>(null);
	const removeRef = useRef<HTMLButtonElement>(null);
	const wasRemoving = useRef(removing);

	// The button under the user's hand is replaced each time, so focus follows to
	// the safe answer, and back to where it was.
	useEffect(() => {
		if (wasRemoving.current === removing) return;
		wasRemoving.current = removing;
		(removing ? keepRef : removeRef).current?.focus();
	}, [removing]);

	return (
		<li
			className="px-3 py-2 space-y-2 rounded border"
			style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
		>
			<div className="flex items-center justify-between gap-3">
				<div className="min-w-0 flex-1">
					<ComputerName
						theme={theme}
						name={device.name}
						federation={device.purpose === 'federation'}
					/>
					<Text theme={theme} dim>
						{removing
							? 'Remove it? It disconnects now and needs a new pairing code to connect again.'
							: `Paired ${new Date(device.createdAt).toLocaleDateString()}`}
					</Text>
				</div>
				<div className="flex items-center gap-2 shrink-0">
					{removing ? (
						<>
							<ActionButton theme={theme} tone="danger" disabled={pending} onClick={onRemove}>
								Remove device
							</ActionButton>
							<ActionButton theme={theme} ref={keepRef} onClick={onKeep}>
								Keep
							</ActionButton>
						</>
					) : (
						<ActionButton
							theme={theme}
							ref={removeRef}
							disabled={pending}
							aria-label={`Remove ${device.name}`}
							onClick={onAskRemove}
						>
							Remove
						</ActionButton>
					)}
				</div>
			</div>
			{device.purpose === 'federation' && !removing && (
				<PermissionRow
					theme={theme}
					title="Network access"
					description={
						device.networkAccess
							? 'Its browser tabs can open what this computer can reach, including servers that only this computer can reach.'
							: 'Its browser tabs cannot open pages through this computer.'
					}
					control={
						<ToggleSwitch
							theme={theme}
							checked={device.networkAccess === true}
							disabled={pending}
							ariaLabel={`Network access for ${device.name}`}
							onChange={onNetworkAccess}
						/>
					}
				/>
			)}
			{agentLink && !removing && (
				<AgentLinkRow theme={theme} link={agentLink} pending={pending} onChange={onAgentLink} />
			)}
		</li>
	);
}
