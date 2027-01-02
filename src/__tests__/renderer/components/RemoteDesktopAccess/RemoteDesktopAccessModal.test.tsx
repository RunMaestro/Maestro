/** The owner's side of pairing: consent, the code, the final yes, and removal. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteAccessState } from '../../../../shared/remoteDesktopAccess';
import { RemoteDesktopAccessModal } from '../../../../renderer/components/RemoteDesktopAccess/RemoteDesktopAccessModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { resetStores } from '../../../helpers';
import { accessState, pairingRequest } from './fixtures';

let state: RemoteAccessState;
const action = vi.fn(async (_action: string, _payload?: unknown) => state);
const close = vi.fn(async () => {});
const previous = window.maestro.remoteAccess;

/** Every action but the poll. */
const actions = () => action.mock.calls.filter(([name]) => name !== 'state');
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const isOpen = () => useModalStore.getState().isOpen('remoteDesktopAccess');

async function show(next: RemoteAccessState = state) {
	state = next;
	const view = render(
		<LayerStackProvider>
			<RemoteDesktopAccessModal theme={mockTheme} />
		</LayerStackProvider>
	);
	await waitFor(() => expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(1), {
		interval: 5,
	});
	return view;
}

describe('RemoteDesktopAccessModal', () => {
	beforeEach(() => {
		resetStores(useModalStore);
		useModalStore.getState().openModal('remoteDesktopAccess');
		state = accessState();
		action.mockClear();
		close.mockClear();
		window.maestro.remoteAccess = {
			open: async () => state,
			action,
			close,
			onVisibility: () => () => {},
		} as typeof window.maestro.remoteAccess;
	});
	afterEach(() => {
		window.maestro.remoteAccess = previous;
	});

	it('will not turn on access without consent', async () => {
		await show();
		fireEvent.click(button('Turn on access and continue'));
		expect(actions()).toEqual([]);
		const consent = screen.getByRole('checkbox');
		expect(consent).toHaveAttribute('aria-invalid', 'true');
		expect(consent).toHaveFocus();

		fireEvent.click(consent);
		await act(async () => fireEvent.click(button('Turn on access and continue')));
		expect(actions()).toEqual([['enable-direct', { consent: true }]]);
	});

	it('drops consent when the network it was given for goes away', async () => {
		state.lan = { ...state.lan, checking: false };
		state.direct = { ...state.direct, origin: undefined };
		await show();
		fireEvent.click(screen.getByLabelText('Connection type'));
		fireEvent.click(await screen.findByText('Local network (LAN)'));
		fireEvent.click(screen.getByRole('checkbox'));
		expect(screen.getByRole('checkbox')).toBeChecked();

		state = { ...state, lanInterfaces: [state.lanInterfaces[1]] };
		await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked(), {
			timeout: 2500,
		});
	});

	it('takes a request from Show code to the final yes', async () => {
		await show(accessState({ requests: [pairingRequest()] }));
		expect(screen.queryByRole('button', { name: 'Manage access' })).toBeNull();

		state = accessState({ requests: [pairingRequest({ state: 'pin-issued', pin: '123456' })] });
		await act(async () => fireEvent.click(button('Show code')));
		expect(actions()).toEqual([['approve', { id: 'request' }]]);
		expect(screen.getByText('Pairing code: 1 2 3 4 5 6')).toBeInTheDocument();
		// A second key press must not reach a button of the step that just appeared.
		expect(screen.getByRole('heading', { level: 3 })).toHaveFocus();

		state = accessState({ requests: [pairingRequest({ state: 'awaiting-confirmation' })] });
		await waitFor(() => button('Pair device and allow control'), { timeout: 2500 });
		expect(screen.getByText(/read and change files/)).toBeInTheDocument();
		await act(async () => fireEvent.click(button('Pair device and allow control')));
		expect(actions().at(-1)).toEqual(['confirm', { id: 'request' }]);
	});

	it('marks a Federation request and its device', async () => {
		await show(
			accessState({
				requests: [pairingRequest({ purpose: 'federation', state: 'awaiting-confirmation' })],
			})
		);
		expect(screen.getByText('Federation')).toBeInTheDocument();
		expect(button('Link Federation station')).toBeInTheDocument();
	});

	it('steps through several requests', async () => {
		await show(
			accessState({
				requests: [
					pairingRequest(),
					pairingRequest({ requestId: 'other', clientName: 'Second Laptop' }),
				],
			})
		);
		fireEvent.click(button('Next request (1)'));
		expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('Second Laptop');
	});

	it('asks before it removes a device, and Escape keeps it', async () => {
		await show(
			accessState({ devices: [{ id: 'device', name: 'Phone Lite', createdAt: Date.now() }] })
		);
		fireEvent.click(button('Manage access'));
		fireEvent.click(button('Remove Phone Lite'));
		expect(button('Keep')).toHaveFocus();

		fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
		expect(button('Remove Phone Lite')).toHaveFocus();
		expect(actions()).toEqual([]);

		fireEvent.click(button('Remove Phone Lite'));
		await act(async () => fireEvent.click(button('Remove device')));
		expect(actions()).toEqual([['revoke-device', { id: 'device' }]]);
	});

	it('goes back one page with Escape, then closes and detaches', async () => {
		const view = await show();
		fireEvent.click(button('Manage access'));
		fireEvent.click(button('Use an HTTPS connection'));
		const escape = () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
		escape();
		expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('Manage access');
		escape();
		expect(isOpen()).toBe(true);
		escape();
		expect(isOpen()).toBe(false);
		view.unmount();
		await waitFor(() => expect(close).toHaveBeenCalledOnce(), { interval: 5 });
	});

	it('blocks another HTTPS address while a transport is on', async () => {
		state.direct = { ...state.direct, enabled: true, ready: true };
		await show();
		fireEvent.click(button('Manage access'));
		expect(button('Turn off Tailscale access')).toBeInTheDocument();
		fireEvent.click(button('Use an HTTPS connection'));
		expect(button('Turn on HTTPS access')).toBeDisabled();
	});

	it('shows a Cloudflare invitation to copy or renew', async () => {
		state.enabled = true;
		state.cloudflare = { ...state.cloudflare, enabled: true, ready: true, running: true };
		state.invitation = {
			text: 'https://pine.example/#maestro-invite=abc',
			qr: 'data:image/png;base64,AAAA',
			expiresAt: Date.now() + 300_000,
		};
		await show();
		expect(screen.getByLabelText('Invitation for Maestro Lite')).toHaveValue(state.invitation.text);
		await act(async () => fireEvent.click(button('Copy invitation')));
		await act(async () => fireEvent.click(button('New invitation')));
		expect(actions()).toEqual([
			['copy-invitation', undefined],
			['invite', { name: 'Office' }],
		]);
	});

	it('confirms before it restarts to install an update', async () => {
		state.updateStatus = { status: 'downloaded', message: 'Ready.' } as never;
		await show();
		fireEvent.click(button('Manage access'));
		fireEvent.click(button('Maestro updates'));
		fireEvent.click(button('Restart and install'));
		expect(actions()).toEqual([]);
		expect(useModalStore.getState().isOpen('confirm')).toBe(true);
	});

	it('keeps a failed action on screen while the state goes on updating', async () => {
		await show();
		action.mockRejectedValueOnce(new Error('The network changed.'));
		fireEvent.click(screen.getByRole('checkbox'));
		await act(async () => fireEvent.click(button('Turn on access and continue')));
		expect(screen.getByRole('alert')).toHaveTextContent('The network changed.');
		await act(async () => new Promise((resolve) => setTimeout(resolve, 1100)));
		expect(screen.getByRole('alert')).toHaveTextContent('The network changed.');
	});

	it('offers network access for a paired computer only, off until the owner turns it on', async () => {
		const device = { id: 'laptop', name: 'Laptop', createdAt: Date.now() };
		await show(
			accessState({
				devices: [
					{ ...device, purpose: 'federation' },
					{ ...device, id: 'phone', name: 'Phone' },
				],
			})
		);
		fireEvent.click(button('Manage access'));
		const toggle = screen.getByRole('switch', { name: 'Network access for Laptop' });
		expect(screen.getAllByRole('switch')).toHaveLength(1);
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		await act(async () => fireEvent.click(toggle));
		expect(actions()).toEqual([['set-network-access', { id: 'laptop', allowed: true }]]);
	});

	it('links agents per computer, in both pairing directions, and says when it waits for the other owner', async () => {
		const link = { allowed: false, status: 'off' as const, agents: [] };
		await show(
			accessState({
				devices: [{ id: 'laptop', name: 'Laptop', createdAt: Date.now(), purpose: 'federation' }],
				agentLinks: [
					{ ...link, id: 'laptop', computer: 'Laptop', pairedAs: 'device' },
					{
						...link,
						id: 'paired:desk',
						computer: 'Desk',
						pairedAs: 'station',
						allowed: true,
						status: 'waiting',
					},
				],
			})
		);
		fireEvent.click(button('Manage access'));
		const device = screen.getByRole('switch', { name: 'Link agents with Laptop' });
		const station = screen.getByRole('switch', { name: 'Link agents with Desk' });
		expect(device).toHaveAttribute('aria-checked', 'false');
		expect(station).toHaveAttribute('aria-checked', 'true');
		expect(screen.getByText('Waiting')).toBeInTheDocument();
		await act(async () => fireEvent.click(device));
		await act(async () => fireEvent.click(station));
		expect(actions()).toEqual([
			['set-agent-link', { id: 'laptop', allowed: true }],
			['set-agent-link', { id: 'paired:desk', allowed: false }],
		]);
	});
});
