import { describe, expect, it } from 'vitest';
import type { LocalPairingRequest } from '../../../../shared/remoteDesktopAccess';
import {
	describeAccess,
	describeRequest,
	expiryCountdown,
	progressLabel,
	selectRequest,
} from '../../../../renderer/components/RemoteDesktopAccess/accessView';
import { accessState, pairingRequest } from './fixtures';

describe('describeAccess', () => {
	it('sends the owner to Tailscale first when it is not ready', () => {
		const state = accessState();
		state.direct = { ...state.direct, origin: undefined, message: 'Tailscale is not installed.' };
		expect(describeAccess(state, 'tailscale', false)).toMatchObject({
			mode: 'unavailable',
			heading: 'Connect Tailscale first',
			reason: 'Tailscale is not installed.',
			showOpenTailscale: true,
			showCheckAgain: true,
		});
	});

	it('offers LAN with no Tailscale, and blocks it with no private network', () => {
		const state = accessState();
		state.direct = { ...state.direct, origin: undefined };
		expect(describeAccess(state, 'lan', true)).toMatchObject({
			mode: 'off',
			showOpenTailscale: false,
		});
		expect(describeAccess(state, 'lan', false)).toMatchObject({
			mode: 'unavailable',
			heading: 'Connect to a local network first',
		});
	});

	it('reports access that is on but lost its network', () => {
		const state = accessState();
		state.lan = { ...state.lan, enabled: true, ready: false, message: 'The network is gone.' };
		expect(describeAccess(state, 'lan', false)).toMatchObject({
			mode: 'blocked',
			heading: 'Reconnect this computer',
			reason: 'The network is gone.',
			showCheckAgain: true,
		});
	});

	it('explains LAN access that works but is not announced', () => {
		const state = accessState();
		state.lan = { ...state.lan, enabled: true, ready: true, message: 'Not announced.' };
		expect(describeAccess(state, 'lan', true)).toMatchObject({
			mode: 'on',
			reason: 'Not announced.',
		});
		expect(describeAccess({ ...state, advertising: true }, 'lan', true).reason).toBeUndefined();
	});

	it('walks Cloudflare from install, to start, to consent', () => {
		const state = accessState();
		const at = (patch: Partial<typeof state.cloudflare>) =>
			describeAccess(
				{ ...state, cloudflare: { ...state.cloudflare, ...patch } },
				'cloudflare',
				false
			);
		expect(at({})).toMatchObject({ showInstallCloudflared: true, showStartTunnel: false });
		expect(at({ installed: true })).toMatchObject({
			showInstallCloudflared: false,
			showStartTunnel: true,
		});
		const running = at({ installed: true, running: true, origin: 'https://pine.example' });
		expect(running).toMatchObject({ mode: 'off', showStartTunnel: false });
		expect(running.status).toContain('pine.example');
	});
});

describe('describeRequest', () => {
	it('names what a device can do before the final yes', () => {
		const copy = describeRequest(pairingRequest({ state: 'awaiting-confirmation' }));
		expect(copy.title).toBe('Allow Phone Lite to control this computer?');
		expect(copy.risk).toContain('read and change files');
	});

	it.each(['awaiting-host', 'awaiting-confirmation', 'paired'] as const)(
		'says a Federation request is one when it is %s',
		(state) => {
			expect(describeRequest(pairingRequest({ state, purpose: 'federation' })).title).toContain(
				'Federation station'
			);
			expect(describeRequest(pairingRequest({ state })).title).not.toContain('Federation');
		}
	);
});

describe('selectRequest', () => {
	const first = pairingRequest({ requestId: 'first' });
	const second = pairingRequest({ requestId: 'second' });

	it('takes the first open request, and keeps the choice while it is listed', () => {
		const state = accessState({ requests: [first, second] });
		expect(selectRequest(state, undefined, undefined).requestId).toBe('first');
		expect(selectRequest(state, 'second', undefined).requestId).toBe('second');
	});

	it('jumps once to the request the owner chose Show code for', () => {
		const state = accessState({ requests: [first, second], focusRequestId: 'second' });
		expect(selectRequest(state, 'first', undefined)).toEqual({
			requestId: 'second',
			focusId: 'second',
		});
		expect(selectRequest(state, 'first', 'second').requestId).toBe('first');
	});

	it('moves on when the chosen request is gone', () => {
		expect(selectRequest(accessState({ requests: [second] }), 'first', undefined).requestId).toBe(
			'second'
		);
	});
});

it('labels progress from the request, then from access', () => {
	const on = accessState();
	on.direct = { ...on.direct, enabled: true, ready: true };
	expect(progressLabel(accessState())).toBe('Get ready');
	expect(progressLabel(on)).toContain('Step 1 of 4');
	expect(
		progressLabel(on, pairingRequest({ state: 'pin-issued' }) as LocalPairingRequest)
	).toContain('Step 3 of 4');
});

it('counts a code down and never below zero', () => {
	expect(expiryCountdown(65_000, 0)).toBe('Expires in 1:05');
	expect(expiryCountdown(0, 5_000)).toBe('Expired');
});
