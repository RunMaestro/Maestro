/**
 * What the Remote Desktop Access modal says and offers for a given state.
 * Pure, so the wording and the rules are readable and testable apart from the
 * layout that draws them.
 */

import type {
	LocalPairingRequest,
	PairingPhase,
	RemoteAccessState,
} from '../../../shared/remoteDesktopAccess';

export type AccessTransport = 'tailscale' | 'lan' | 'cloudflare';
export type AccessMode = 'checking' | 'unavailable' | 'off' | 'on' | 'blocked';

export const TRANSPORT_OPTIONS: Array<{ value: AccessTransport; label: string }> = [
	{ value: 'tailscale', label: 'Tailscale' },
	{ value: 'lan', label: 'Local network (LAN)' },
	{ value: 'cloudflare', label: 'Cloudflare Tunnel (HTTPS)' },
];

/** Long-form name of each transport, as Manage access lists it. */
export const TRANSPORT_ACCESS_LABEL: Record<AccessTransport, string> = {
	tailscale: 'Access over Tailscale',
	lan: 'Access over local network (LAN)',
	cloudflare: 'Access over Cloudflare Tunnel',
};

/** What to know before choosing a transport. Tailscale needs no warning. */
export const TRANSPORT_HELP: Partial<Record<AccessTransport, string>> = {
	lan: 'Use a trusted local network. LAN traffic is not encrypted. Both computers must be on the same network; Tailscale is not required.',
	cloudflare:
		'Uses a cloudflared HTTPS tunnel so another Maestro or Maestro Lite can connect from anywhere with an invitation. Pairing still requires a 6-digit code and your approval.',
};

const OPEN_PHASES: readonly PairingPhase[] = [
	'awaiting-host',
	'pin-issued',
	'awaiting-confirmation',
	'approved',
];

export function isOpenRequest(request: LocalPairingRequest): boolean {
	return OPEN_PHASES.includes(request.state);
}

/** The transport that is on, which locks the choice; `undefined` when none is. */
export function activeTransport(state: RemoteAccessState): AccessTransport | undefined {
	if (state.lan.enabled) return 'lan';
	if (state.direct.enabled) return 'tailscale';
	if (state.cloudflare.enabled) return 'cloudflare';
	return undefined;
}

/** HTTPS access to an address the user already has, with none of the three transports on. */
export function isAttendedHttpsOn(state: RemoteAccessState): boolean {
	return state.enabled && !activeTransport(state);
}

/** Whether another computer can reach this one and ask to pair. */
export function isReadyForRequests(state: RemoteAccessState): boolean {
	return (
		state.direct.ready || state.lan.ready || state.cloudflare.ready || isAttendedHttpsOn(state)
	);
}

export interface AccessView {
	mode: AccessMode;
	heading: string;
	status: string;
	/** The provider's own account of what is wrong, or of why this computer may not be found. */
	reason?: string;
	showOpenTailscale: boolean;
	showStartTunnel: boolean;
	showInstallCloudflared: boolean;
	showCheckAgain: boolean;
}

function accessMode(
	state: RemoteAccessState,
	transport: AccessTransport,
	hasNetwork: boolean
): AccessMode {
	if (transport === 'cloudflare') {
		const { enabled, ready, running, origin, checking, starting } = state.cloudflare;
		if (enabled) return ready ? 'on' : 'blocked';
		if (running && origin) return 'off';
		return checking || starting ? 'checking' : 'unavailable';
	}
	const access = transport === 'lan' ? state.lan : state.direct;
	if (access.enabled) return access.ready ? 'on' : 'blocked';
	if (access.origin || (transport === 'lan' && hasNetwork)) return 'off';
	return access.checking ? 'checking' : 'unavailable';
}

function hostOf(origin: string): string {
	try {
		return new URL(origin).host;
	} catch {
		return origin;
	}
}

function statusText(state: RemoteAccessState, transport: AccessTransport, mode: AccessMode) {
	const { starting, installed, origin } = state.cloudflare;
	switch (mode) {
		case 'checking':
			if (transport === 'lan') return 'Checking the local network...';
			if (transport === 'tailscale') return 'Checking Tailscale on this computer...';
			return starting
				? 'Starting Cloudflare tunnel...'
				: 'Checking Cloudflare tunnel on this computer...';
		case 'unavailable':
			if (transport === 'lan') {
				return 'No private local network is available on this computer.';
			}
			if (transport === 'tailscale') return "Tailscale isn't ready on this computer.";
			return installed
				? 'Cloudflare tunnel is off.'
				: 'cloudflared is not installed on this computer.';
		case 'off':
			if (transport === 'cloudflare') {
				const running = origin ? `Cloudflare tunnel is running (${hostOf(origin)}). ` : '';
				return `${running}Turn on access to create an invitation for another Maestro or Maestro Lite.`;
			}
			return transport === 'lan'
				? 'Turn on access so another Maestro or Maestro Lite can find this computer on your local network. Each new device needs a pairing code and your approval.'
				: 'Turn on access so another Maestro or Maestro Lite on your other devices can find this computer over Tailscale. Each new device needs a pairing code and your approval.';
		case 'on':
			if (transport === 'cloudflare') {
				return 'On. Devices with an invitation can request pairing over your Cloudflare tunnel.';
			}
			return transport === 'lan'
				? 'On. Devices on your local network can find this computer and ask to pair.'
				: 'On. Devices on your Tailscale network can find this computer and ask to pair.';
		case 'blocked':
			return transport === 'cloudflare'
				? "Access is on, but the Cloudflare tunnel isn't available right now."
				: "Access is on, but other devices can't reach this computer right now.";
	}
}

function headingText(state: RemoteAccessState, transport: AccessTransport, mode: AccessMode) {
	if (mode === 'checking') {
		return transport === 'cloudflare' && state.cloudflare.starting
			? 'Starting Cloudflare tunnel'
			: 'Checking this computer';
	}
	if (mode === 'blocked') return 'Reconnect this computer';
	if (mode !== 'unavailable') return 'Allow another Maestro to control this computer';
	if (transport === 'lan') return 'Connect to a local network first';
	if (transport === 'tailscale') return 'Connect Tailscale first';
	return state.cloudflare.installed ? 'Start Cloudflare tunnel first' : 'Install cloudflared first';
}

/** Everything the access step shows for one transport. */
export function describeAccess(
	state: RemoteAccessState,
	transport: AccessTransport,
	hasNetwork: boolean
): AccessView {
	const mode = accessMode(state, transport, hasNetwork);
	const { cloudflare } = state;
	const stopped = mode === 'unavailable' || mode === 'blocked';
	const unannounced = transport === 'lan' && state.lan.ready && !state.advertising;
	const showReason = stopped || unannounced;
	const provider = transport === 'lan' ? state.lan : state.direct;
	return {
		mode,
		heading: headingText(state, transport, mode),
		status: statusText(state, transport, mode),
		reason: !showReason
			? undefined
			: transport === 'cloudflare'
				? cloudflare.error || cloudflare.message
				: provider.message,
		showOpenTailscale: transport === 'tailscale' && stopped,
		showStartTunnel:
			transport === 'cloudflare' && (cloudflare.starting || (stopped && cloudflare.installed)),
		showInstallCloudflared:
			transport === 'cloudflare' && mode === 'unavailable' && !cloudflare.installed,
		showCheckAgain: showReason,
	};
}

/** Where the owner is in pairing, shown above the step's heading. */
export function progressLabel(state: RemoteAccessState, request?: LocalPairingRequest): string {
	switch (request?.state) {
		case 'awaiting-host':
			return 'Step 2 of 4 · Approve the request';
		case 'pin-issued':
			return 'Step 3 of 4 · Enter the code';
		case 'awaiting-confirmation':
		case 'approved':
			return 'Step 4 of 4 · Allow access';
		case 'paired':
			return 'Pairing complete';
		case undefined:
			break;
		default:
			return 'Request closed';
	}
	if (!isReadyForRequests(state)) return 'Get ready';
	return state.cloudflare.ready
		? 'Step 1 of 4 · Share the invitation'
		: 'Step 1 of 4 · Choose this computer';
}

export interface RequestCopy {
	title: string;
	lines: string[];
	/** What approving grants. Shown only on the final consent. */
	risk?: string;
	/** Secondary advice, drawn dim. */
	note?: string;
}

/** The words of one pairing request, for Lite or for a Federation station. */
export function describeRequest(request: LocalPairingRequest): RequestCopy {
	const { clientName: name } = request;
	const federation = request.purpose === 'federation';
	switch (request.state) {
		case 'awaiting-host':
			return federation
				? {
						title: `${name} wants to link this computer as a Federation station`,
						lines: [
							"If you started this on that computer, choose Show code. You'll approve Federation station access in a separate step.",
						],
						note: "The name comes from the other computer. If you didn't start this, choose Decline.",
					}
				: {
						title: `${name} wants to connect`,
						lines: [
							"If you started this on that device, choose Show code. You'll approve access in a separate step.",
						],
						note: "The name comes from the device itself. If you didn't start this, choose Decline.",
					};
		case 'pin-issued':
			return { title: `Enter this code on ${name}`, lines: [] };
		case 'awaiting-confirmation':
			return federation
				? {
						title: `Link this computer to ${name} as a Federation station?`,
						lines: [`The code was entered correctly on ${name}.`],
						risk: `${name} will be able to link this computer as a Federation station, list and run your agents and terminals, use your chats, read and change files on this computer, and open web pages through its network, including servers that only this computer can reach. Access lasts until you remove the device under Paired devices.`,
						note: 'Approve only if you started this Federation station link on that computer.',
					}
				: {
						title: `Allow ${name} to control this computer?`,
						lines: [`The code was entered correctly on ${name}.`],
						risk: `${name} will be able to use your chats, run agents and terminals, and read and change files on this computer. Access lasts until you remove the device under Paired devices.`,
						note: 'Approve only if you started this request on that device.',
					};
		case 'approved':
			return {
				title: federation
					? `Finishing Federation link with ${name}...`
					: `Finishing pairing with ${name}...`,
				lines: [],
				note: `${name} is saving its access.`,
			};
		case 'paired':
			return federation
				? {
						title: `${name} is linked as a Federation station`,
						lines: [
							`Continue on ${name}. Next time it can reconnect as a Federation station without a code.`,
							'To let the agents on both computers work with each other, turn on Link agents in Manage access here and there.',
						],
					}
				: {
						title: `${name} is paired`,
						lines: [`Continue in Lite on ${name}. Next time it can reconnect without a code.`],
					};
		default:
			return {
				title:
					request.state === 'expired'
						? 'The pairing code expired'
						: request.state === 'locked'
							? 'Too many incorrect codes'
							: 'This request was closed',
				lines: [
					federation
						? `Start a new Federation link request on ${name} when you are ready.`
						: `Start a new request in Lite on ${name} when you are ready.`,
				],
			};
	}
}

/** What a screen reader hears when a request moves on; `undefined` when it need not. */
export function requestAnnouncement(request: LocalPairingRequest): string | undefined {
	switch (request.state) {
		case 'awaiting-host':
			return `Pairing request from ${request.clientName}.`;
		case 'pin-issued':
			return `Code ready. Enter it on ${request.clientName}.`;
		case 'awaiting-confirmation':
			return `Code accepted. Approve or decline ${request.clientName}.`;
		default:
			return undefined;
	}
}

/** Time left on a code, counted down once a second. */
export function expiryCountdown(expiresAt: number, now: number): string {
	const seconds = Math.max(0, Math.round((expiresAt - now) / 1000));
	if (!seconds) return 'Expired';
	return `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const clock = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });

export function clockTime(at: number): string {
	return clock.format(at);
}

/**
 * Which request the modal shows. The one the owner just chose Show code for
 * wins, once; after that their own choice stays until it leaves the list, and
 * then the first open request takes its place.
 */
export function selectRequest(
	state: RemoteAccessState,
	selectedId: string | undefined,
	handledFocusId: string | undefined
): { requestId?: string; focusId?: string } {
	const focused = state.requests.find((row) => row.requestId === state.focusRequestId);
	if (focused && isOpenRequest(focused) && focused.requestId !== handledFocusId) {
		return { requestId: focused.requestId, focusId: focused.requestId };
	}
	if (state.requests.some((row) => row.requestId === selectedId)) return { requestId: selectedId };
	return { requestId: state.requests.find(isOpenRequest)?.requestId };
}
