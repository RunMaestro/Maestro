import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	BridgeTransportError,
	formatUserFacingBridgeError,
	isBridgeRecoverableReadError,
	isBridgeTransportError,
	isExpectedBridgeError,
	isBridgeTransportReady,
	isBridgeNotSentError,
	waitForBridgeTransportReady,
	WEB_BRIDGE_STATE_EVENT,
	withBridgeReadRecovery,
} from '../../shared/bridgeError';

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('bridge transport control flow', () => {
	it('recognizes unsent and read-only failures without suppressing uncertain submissions', () => {
		expect(isExpectedBridgeError(new BridgeTransportError('restoring', 'BRIDGE_RESTORING'))).toBe(
			true
		);
		expect(
			isExpectedBridgeError(new BridgeTransportError('timeout', 'BRIDGE_TIMEOUT', 'read-only'))
		).toBe(true);
		expect(
			isExpectedBridgeError(
				new BridgeTransportError(
					'save acknowledgement lost',
					'BRIDGE_SUBMISSION_UNCERTAIN',
					'unknown'
				)
			)
		).toBe(false);
		expect(
			isExpectedBridgeError(new Error('Submission uncertainty: process:spawn timed out'))
		).toBe(false);
		expect(isExpectedBridgeError(new Error('Bridge request timed out: process:spawn'))).toBe(false);
		expect(isExpectedBridgeError(new Error('Bridge request timed out: groupChat:list'))).toBe(true);
		expect(isExpectedBridgeError(new Error('Unexpected restore failure'))).toBe(false);
	});

	it('requires a known transport code and submission classification for serialized errors', () => {
		expect(isBridgeTransportError({ name: 'BridgeTransportError', code: 'BRIDGE_UNKNOWN' })).toBe(
			false
		);
		expect(isBridgeTransportError({ name: 'BridgeTransportError', code: 'BRIDGE_TIMEOUT' })).toBe(
			false
		);
		expect(
			isExpectedBridgeError({
				name: 'BridgeTransportError',
				code: 'BRIDGE_TIMEOUT',
				submission: 'read-only',
			})
		).toBe(true);
	});

	it('permits native work and pauses browser work until reconciliation completes', () => {
		expect(isBridgeTransportReady()).toBe(true);
		vi.stubGlobal('window', { __MAESTRO_BRIDGE_STATE__: 'reconnecting' });
		expect(isBridgeTransportReady()).toBe(false);
		(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'connected';
		expect(isBridgeTransportReady()).toBe(true);
	});

	it('treats only a locally refused request as known unsent (#2306)', () => {
		expect(
			isBridgeNotSentError(
				new BridgeTransportError(
					'Not submitted',
					'BRIDGE_RECONNECTING',
					'not-sent',
					'process:spawn'
				)
			)
		).toBe(true);
		// Sent with no answer: the host may have run it, so it is never replayed.
		expect(
			isBridgeNotSentError(
				new BridgeTransportError('lost', 'BRIDGE_SUBMISSION_UNCERTAIN', 'unknown', 'process:spawn')
			)
		).toBe(false);
		expect(isBridgeNotSentError(new Error('Not submitted: reconnecting to the host.'))).toBe(false);
	});

	it('waits for the bridge to report connected, or gives up after the timeout', async () => {
		vi.useFakeTimers();
		try {
			const bridgeWindow = Object.assign(new EventTarget(), {
				__MAESTRO_BRIDGE_STATE__: 'reconnecting',
			});
			vi.stubGlobal('window', bridgeWindow);
			const reconnected = waitForBridgeTransportReady(10_000);
			bridgeWindow.__MAESTRO_BRIDGE_STATE__ = 'connected';
			bridgeWindow.dispatchEvent(new Event(WEB_BRIDGE_STATE_EVENT));
			await expect(reconnected).resolves.toBe(true);

			bridgeWindow.__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
			const stillDown = waitForBridgeTransportReady(10_000);
			await vi.advanceTimersByTimeAsync(10_000);
			await expect(stillDown).resolves.toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('auto-recovers safe read operations across transient disconnects without retrying host errors', async () => {
		const bridgeWindow = Object.assign(new EventTarget(), {
			__MAESTRO_BRIDGE_STATE__: 'connected',
		});
		vi.stubGlobal('window', bridgeWindow);

		let calls = 0;
		const onReconnecting = vi.fn();
		const pending = withBridgeReadRecovery(
			async () => {
				calls++;
				if (calls === 1) {
					bridgeWindow.__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
					throw new BridgeTransportError(
						'bridge disconnected: connection lost before response to fs:directoryInfo',
						'BRIDGE_DISCONNECTED',
						'read-only',
						'fs:directoryInfo'
					);
				}
				return { ok: true };
			},
			{ onReconnecting, waitTimeoutMs: 5_000 }
		);

		await Promise.resolve();
		await Promise.resolve();
		expect(onReconnecting).toHaveBeenCalledTimes(1);

		bridgeWindow.__MAESTRO_BRIDGE_STATE__ = 'connected';
		bridgeWindow.dispatchEvent(new Event(WEB_BRIDGE_STATE_EVENT));
		await expect(pending).resolves.toEqual({ ok: true });
		expect(calls).toBe(2);

		// Real host errors and uncertain mutations must never be retried.
		let hostCalls = 0;
		await expect(
			withBridgeReadRecovery(async () => {
				hostCalls++;
				throw new Error('ENOENT: no such directory');
			})
		).rejects.toThrow('ENOENT');
		expect(hostCalls).toBe(1);

		let uncertainCalls = 0;
		await expect(
			withBridgeReadRecovery(async () => {
				uncertainCalls++;
				throw new BridgeTransportError('lost ack', 'BRIDGE_SUBMISSION_UNCERTAIN', 'unknown');
			})
		).rejects.toThrow('lost ack');
		expect(uncertainCalls).toBe(1);

		expect(
			isBridgeRecoverableReadError(
				new BridgeTransportError(
					'bridge disconnected: connection lost before response to fs:directoryInfo',
					'BRIDGE_DISCONNECTED',
					'read-only',
					'fs:directoryInfo'
				)
			)
		).toBe(true);
		expect(
			formatUserFacingBridgeError(
				new BridgeTransportError(
					'bridge disconnected: connection lost before response to fs:directoryInfo',
					'BRIDGE_DISCONNECTED',
					'read-only',
					'fs:directoryInfo'
				),
				'Fallback'
			)
		).toContain('Connection to the Maestro host was interrupted');
		expect(formatUserFacingBridgeError(new Error('Host directory not found'), 'Fallback')).toBe(
			'Host directory not found'
		);
	});
});
