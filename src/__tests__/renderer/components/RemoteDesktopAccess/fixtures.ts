import type {
	LocalPairingRequest,
	RemoteAccessState,
} from '../../../../shared/remoteDesktopAccess';

/** A computer with every transport available and none turned on. */
export function accessState(overrides: Partial<RemoteAccessState> = {}): RemoteAccessState {
	return {
		enabled: false,
		direct: {
			enabled: false,
			ready: false,
			checking: false,
			message: 'Tailscale access is off.',
			origin: 'http://100.91.0.2:4733',
		},
		lan: {
			enabled: false,
			ready: false,
			checking: false,
			message: 'Local network access is off.',
		},
		cloudflare: {
			enabled: false,
			ready: false,
			checking: false,
			starting: false,
			installed: false,
			running: false,
			message: 'Install cloudflared.',
		},
		advertising: false,
		requests: [],
		devices: [],
		agentLinks: [],
		interfaces: [
			{ name: 'Wi-Fi', address: '192.168.50.2' },
			{ name: 'Public', address: '192.0.2.2' },
		],
		lanInterfaces: [
			{ name: 'Wi-Fi', address: '192.168.50.2' },
			{ name: 'Ethernet', address: '10.0.0.2' },
		],
		endpoints: [],
		name: 'Office',
		...overrides,
	};
}

export function pairingRequest(overrides: Partial<LocalPairingRequest> = {}): LocalPairingRequest {
	return {
		requestId: 'request',
		clientName: 'Phone Lite',
		endpoint: 'http://100.91.0.2:4733',
		state: 'awaiting-host',
		expiresAt: Date.now() + 60_000,
		...overrides,
	};
}
