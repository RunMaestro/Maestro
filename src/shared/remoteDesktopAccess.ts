/**
 * Remote Desktop Access: what the host-owned pairing controls show and accept.
 *
 * The main process (`src/main/lite/pairing/host-access.ts`) owns the access
 * itself. The desktop modal (`src/renderer/components/RemoteDesktopAccess/`)
 * reads this state and sends these actions over desktop-only IPC, so a web
 * client or a paired device can never approve itself.
 */

import type { AgentLinkSummary } from './agentLinks';

export type PairedDevicePurpose = 'lite' | 'federation';

/** Where one pairing request stands. */
export type PairingPhase =
	| 'awaiting-host'
	| 'pin-issued'
	| 'awaiting-confirmation'
	| 'approved'
	| 'paired'
	| 'cancelled'
	| 'expired'
	| 'locked';

/** A pairing request as the host's own screen sees it, code included. */
export interface LocalPairingRequest {
	requestId: string;
	clientName: string;
	endpoint: string;
	state: PairingPhase;
	expiresAt: number;
	purpose?: PairedDevicePurpose;
	pin?: string;
}

/** A private listener (Tailscale or LAN) on this computer. */
export interface DirectAccessState {
	enabled: boolean;
	ready: boolean;
	checking: boolean;
	message: string;
	origin?: string;
}

export interface LanAccessState extends DirectAccessState {
	interfaceAddress?: string;
}

export interface CloudflareAccessState {
	enabled: boolean;
	ready: boolean;
	checking: boolean;
	starting: boolean;
	installed: boolean;
	running: boolean;
	origin?: string;
	error?: string;
	message: string;
}

export interface RemoteAccessInvitation {
	text: string;
	/** PNG data URL. */
	qr: string;
	expiresAt: number;
}

export interface RemoteAccessDevice {
	id: string;
	name: string;
	createdAt: number;
	purpose?: PairedDevicePurpose;
	/** Whether its browser tabs may open pages through this computer's network. Absent is no. */
	networkAccess?: boolean;
}

export interface NetworkInterfaceChoice {
	name: string;
	address: string;
}

export interface RemoteAccessState {
	enabled: boolean;
	direct: DirectAccessState;
	lan: LanAccessState;
	cloudflare: CloudflareAccessState;
	advertising: boolean;
	requests: LocalPairingRequest[];
	devices: RemoteAccessDevice[];
	/** Every computer linked with this one, in either direction, with its agent link. */
	agentLinks: AgentLinkSummary[];
	/** The request the owner chose Show code for, so the controls open on it. */
	focusRequestId?: string;
	error?: string;
	invitation?: RemoteAccessInvitation;
	/** Every interface, for announcing an HTTPS address. */
	interfaces: NetworkInterfaceChoice[];
	/** Private interfaces only, for direct LAN access. */
	lanInterfaces: NetworkInterfaceChoice[];
	endpoints: string[];
	name: string;
	expiresAt?: number;
	updateStatus?: { status: string; message: string };
}

export type RemoteAccessAction =
	| 'state'
	| 'inspect'
	| 'start-tunnel'
	| 'open-cloudflared-install'
	| 'open-tailscale'
	| 'enable-direct'
	| 'disable-direct'
	| 'enable-lan'
	| 'disable-lan'
	| 'enable-cloudflare'
	| 'disable-cloudflare'
	| 'enable'
	| 'stop'
	| 'invite'
	| 'copy-invitation'
	| 'approve'
	| 'confirm'
	| 'revoke'
	| 'revoke-device'
	| 'set-network-access'
	| 'set-agent-link'
	| 'update-check'
	| 'update-download'
	| 'update-install';

export interface RemoteAccessPayload {
	name?: string;
	endpoint?: string;
	interfaceAddress?: string;
	/** The request, device or linked computer an action is about. */
	id?: string;
	consent?: boolean;
	/** `set-network-access` and `set-agent-link`: on or off. */
	allowed?: boolean;
	lan?: boolean;
	advanced?: boolean;
}

/** Invoked by the desktop modal. All three refuse any other caller. */
export const REMOTE_ACCESS_OPEN_CHANNEL = 'remoteAccess:open';
export const REMOTE_ACCESS_ACTION_CHANNEL = 'remoteAccess:action';
export const REMOTE_ACCESS_CLOSE_CHANNEL = 'remoteAccess:close';
/** Pushed to a window: show (`true`) or dismiss (`false`) the modal. */
export const REMOTE_ACCESS_VISIBILITY_CHANNEL = 'remoteAccess:visibility';

export const REMOTE_ACCESS_DESKTOP_ONLY_CHANNELS = [
	REMOTE_ACCESS_OPEN_CHANNEL,
	REMOTE_ACCESS_ACTION_CHANNEL,
	REMOTE_ACCESS_CLOSE_CHANNEL,
	REMOTE_ACCESS_VISIBILITY_CHANNEL,
] as const;
