import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const notifyToast = vi.fn();
vi.mock('../../../../renderer/stores/notificationStore', () => ({
	notifyToast: (...args: unknown[]) => notifyToast(...args),
}));

import { useSshReachability } from '../../../../renderer/hooks/remote/useSshReachability';
import { useSshOutageStore } from '../../../../renderer/stores/sshOutageStore';
import type { SshReachabilityEvent } from '../../../../shared/sshConnection';

const down: SshReachabilityEvent = {
	remoteId: 'r1',
	remoteName: 'pedtome',
	reachable: false,
	message: 'Unable to connect to "pedtome" over SSH.',
	since: 1,
};
const up: SshReachabilityEvent = {
	remoteId: 'r1',
	remoteName: 'pedtome',
	reachable: true,
	since: 2,
};

let push: (event: SshReachabilityEvent) => void;

beforeEach(() => {
	notifyToast.mockReset();
	useSshOutageStore.setState({ outages: {} });
	(window as any).maestro = {
		...((window as any).maestro || {}),
		sshRemote: {
			getReachability: vi.fn().mockResolvedValue({ success: true, unreachable: [] }),
			onReachability: (cb: (event: SshReachabilityEvent) => void) => {
				push = cb;
				return () => {};
			},
		},
	};
});

describe('useSshReachability', () => {
	it('hydrates the remotes already down', async () => {
		(window as any).maestro.sshRemote.getReachability.mockResolvedValue({
			success: true,
			unreachable: [down],
		});
		renderHook(() => useSshReachability());
		await waitFor(() => expect(useSshOutageStore.getState().outages.r1).toBeDefined());
	});

	it('stays quiet when a remote the user never saw comes back', () => {
		renderHook(() => useSshReachability());
		push(down);
		push(up);
		expect(notifyToast).not.toHaveBeenCalled();
		expect(useSshOutageStore.getState().outages).toEqual({});
	});

	it('clears an outage the user saw without a recovery toast', () => {
		renderHook(() => useSshReachability());
		push(down);
		useSshOutageStore.getState().surface('r1');
		expect(useSshOutageStore.getState().outages.r1).toBeDefined();
		push(up);
		expect(notifyToast).not.toHaveBeenCalled();
		expect(useSshOutageStore.getState().outages).toEqual({});
	});
});
