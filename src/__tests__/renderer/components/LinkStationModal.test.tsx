import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscoveryPairingState } from '../../../shared/lite-discovery';

const runtimeContextMock = vi.hoisted(() => ({
	isWebDesktop: vi.fn(() => false),
}));

vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => runtimeContextMock.isWebDesktop(),
	isElectronDesktop: () => !runtimeContextMock.isWebDesktop(),
}));

import { LinkStationModalHost } from '../../../renderer/components/LinkStationModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useFederationStationStore } from '../../../renderer/services/federationStations';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { mockTheme } from '../../helpers/mockTheme';
import { resetStores } from '../../helpers';

function makePairState(overrides: Partial<DiscoveryPairingState> = {}): DiscoveryPairingState {
	return {
		discovery: {
			running: true,
			generation: 1,
			candidates: [],
			errors: [],
			sources: {
				tailscale: { status: 'empty', message: 'No Tailscale Maestro hosts found.' },
			},
			...(overrides.discovery ?? {}),
		},
		pairing: {
			phase: 'idle',
			...(overrides.pairing ?? {}),
		},
	};
}

describe('LinkStationModal', () => {
	let previousFederation: typeof window.maestro.federation;
	let pairStateHandlers: Set<(state: DiscoveryPairingState) => void>;
	let pairStartMock: ReturnType<typeof vi.fn>;
	let pairStopMock: ReturnType<typeof vi.fn>;
	let pairRequestMock: ReturnType<typeof vi.fn>;
	let pairSubmitMock: ReturnType<typeof vi.fn>;
	let pairCancelMock: ReturnType<typeof vi.fn>;
	let pairImportMock: ReturnType<typeof vi.fn>;
	let listPairedStationsMock: ReturnType<typeof vi.fn>;
	let removePairedStationMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		resetStores(useModalStore, usePeerMirrorStore, useSettingsStore, useFederationStationStore);
		runtimeContextMock.isWebDesktop.mockReturnValue(false);
		useSettingsStore.setState({ federationHostedAgents: true });
		useModalStore.getState().openModal('linkStation');

		previousFederation = window.maestro.federation;
		pairStateHandlers = new Set();
		pairStartMock = vi.fn().mockResolvedValue(makePairState());
		pairStopMock = vi.fn().mockResolvedValue(undefined);
		pairRequestMock = vi
			.fn()
			.mockResolvedValue(makePairState({ pairing: { phase: 'awaiting-host' } }));
		pairSubmitMock = vi
			.fn()
			.mockResolvedValue(makePairState({ pairing: { phase: 'awaiting-confirmation' } }));
		pairCancelMock = vi.fn().mockResolvedValue(makePairState({ pairing: { phase: 'idle' } }));
		pairImportMock = vi.fn().mockResolvedValue(makePairState());
		listPairedStationsMock = vi.fn().mockResolvedValue([]);
		removePairedStationMock = vi.fn().mockResolvedValue(true);

		window.maestro.federation = {
			...previousFederation,
			listPairedStations: listPairedStationsMock,
			removePairedStation: removePairedStationMock,
			pairStart: pairStartMock,
			pairStop: pairStopMock,
			pairRequest: pairRequestMock,
			pairSubmit: pairSubmitMock,
			pairCancel: pairCancelMock,
			pairImport: pairImportMock,
			onPairState: vi.fn((handler: (state: DiscoveryPairingState) => void) => {
				pairStateHandlers.add(handler);
				return () => {
					pairStateHandlers.delete(handler);
				};
			}),
		} as typeof window.maestro.federation;
	});

	afterEach(() => {
		window.maestro.federation = previousFederation;
		vi.restoreAllMocks();
	});

	const renderModal = () =>
		render(
			<LayerStackProvider>
				<LinkStationModalHost theme={mockTheme} />
			</LayerStackProvider>
		);

	it('shows Link Host and Pair a Maestro tabs on desktop and lists paired stations with transport badges', async () => {
		listPairedStationsMock.mockResolvedValue([
			{
				stationId: 'paired:ts-1',
				displayName: 'Studio Mac',
				instanceId: 'inst-1',
				transport: { kind: 'tailscale', origin: 'https://studio.ts.net' },
				enabled: true,
				createdAt: 1,
			},
			{
				stationId: 'paired:cf-1',
				displayName: 'Cloud Demo',
				instanceId: 'inst-2',
				transport: { kind: 'cloudflare', origin: 'https://demo.trycloudflare.com' },
				enabled: true,
				createdAt: 2,
			},
		]);

		renderModal();

		expect(screen.getByRole('tab', { name: 'Link Host' })).toBeInTheDocument();
		expect(screen.getByRole('tab', { name: 'Pair a Maestro' })).toBeInTheDocument();

		await waitFor(() => {
			expect(screen.getByText('Studio Mac')).toBeInTheDocument();
			expect(screen.getByText('Cloud Demo')).toBeInTheDocument();
		});
		expect(screen.getByText('Tailscale')).toBeInTheDocument();
		expect(screen.getByText('Temporary')).toBeInTheDocument();
	});

	it('hides the Pair a Maestro tab when running in web-desktop', async () => {
		runtimeContextMock.isWebDesktop.mockReturnValue(true);

		renderModal();

		await waitFor(() => {
			expect(screen.getByRole('heading', { name: 'Link Station' })).toBeInTheDocument();
		});
		expect(screen.queryByRole('tab', { name: 'Pair a Maestro' })).not.toBeInTheDocument();
		expect(screen.queryByRole('tab', { name: 'Link Host' })).not.toBeInTheDocument();
		expect(pairStartMock).not.toHaveBeenCalled();
		expect(listPairedStationsMock).not.toHaveBeenCalled();
	});

	it('shows the Hosted Agents opt-in prompt with 1-click enable inside Pair a Maestro', async () => {
		useSettingsStore.setState({ federationHostedAgents: false });
		renderModal();

		fireEvent.click(screen.getByRole('tab', { name: 'Pair a Maestro' }));

		expect(screen.getByText('Enable Hosted Agents to connect stations')).toBeInTheDocument();
		const enableBtn = screen.getByRole('button', { name: 'Enable Hosted Agents' });
		fireEvent.click(enableBtn);

		await waitFor(() => {
			expect(useSettingsStore.getState().federationHostedAgents).toBe(true);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('federationHostedAgents', true);
		});
	});

	it('auto-starts Tailscale discovery, displays LAN warning and Cloudflare Temporary label, and stops discovery on switch', async () => {
		pairStartMock.mockResolvedValue(
			makePairState({
				discovery: {
					running: true,
					generation: 3,
					candidates: [
						{
							key: 'ts:mac-mini',
							id: 'mac-mini',
							name: 'Mac Mini',
							endpoint: 'https://mac-mini.ts.net',
							source: 'tailscale',
							expiresAt: Date.now() + 60_000,
							availability: 'ready',
						},
					],
					errors: [],
					sources: {
						tailscale: { status: 'ready', message: '1 host found' },
					},
				},
			})
		);

		renderModal();
		fireEvent.click(screen.getByRole('tab', { name: 'Pair a Maestro' }));

		await waitFor(() => {
			expect(pairStartMock).toHaveBeenCalledWith({ tailscale: true, lan: false });
			expect(screen.getByText('Mac Mini')).toBeInTheDocument();
		});

		// LAN opt-in warning text
		expect(
			screen.getByText('Unencrypted HTTP on your local network - only use on networks you trust')
		).toBeInTheDocument();
		const lanCheckbox = screen.getByLabelText('Also search local network (LAN)');
		fireEvent.click(lanCheckbox);
		await waitFor(() => {
			expect(pairStartMock).toHaveBeenCalledWith({ tailscale: true, lan: true });
		});

		// Cloudflare Temporary badge & warning
		expect(screen.getByText('Cloudflare Tunnel')).toBeInTheDocument();
		expect(screen.getByText('Temporary')).toBeInTheDocument();
		expect(
			screen.getByText(
				'Temporary quick-tunnel link - if the remote tunnel restarts, import a new invitation'
			)
		).toBeInTheDocument();

		// Switching back to Link Host calls pairStop
		fireEvent.click(screen.getByRole('tab', { name: 'Link Host' }));
		expect(pairStopMock).toHaveBeenCalled();
	});

	it('walks through the PIN pairing flow from Pair request to 6-digit PIN submission', async () => {
		pairStartMock.mockResolvedValue(
			makePairState({
				discovery: {
					running: true,
					generation: 7,
					candidates: [
						{
							key: 'ts:build-mac',
							id: 'build-mac',
							name: 'Build Mac',
							endpoint: 'https://build-mac.ts.net',
							source: 'tailscale',
							expiresAt: Date.now() + 60_000,
							availability: 'ready',
						},
					],
					errors: [],
					sources: {},
				},
			})
		);

		renderModal();
		fireEvent.click(screen.getByRole('tab', { name: 'Pair a Maestro' }));

		await waitFor(() => {
			expect(screen.getByText('Build Mac')).toBeInTheDocument();
		});

		fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
		await waitFor(() => {
			expect(pairRequestMock).toHaveBeenCalledWith({
				key: 'ts:build-mac',
				generation: 7,
				name: 'Build Mac',
			});
			expect(
				screen.getByText('Approve on the other computer to show its 6-digit code')
			).toBeInTheDocument();
		});

		// Host issues PIN
		act(() => {
			for (const handler of pairStateHandlers) {
				handler(makePairState({ pairing: { phase: 'pin-issued' } }));
			}
		});

		const pinField = screen.getByLabelText('6-digit pairing code');
		fireEvent.change(pinField, { target: { value: '123456' } });
		fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

		await waitFor(() => {
			expect(pairSubmitMock).toHaveBeenCalledWith('123456');
			expect(screen.getByText('Confirm access on the other computer')).toBeInTheDocument();
		});
	});

	it('hides Cancel and skips pairCancel on unmount while pairing is finishing', async () => {
		pairStartMock.mockResolvedValue(
			makePairState({
				discovery: {
					running: true,
					generation: 1,
					candidates: [
						{
							key: 'ts:studio',
							id: 'studio',
							name: 'Studio Mac',
							endpoint: 'https://studio.ts.net',
							source: 'tailscale',
							expiresAt: Date.now() + 60_000,
							availability: 'ready',
						},
					],
					errors: [],
					sources: {},
				},
			})
		);

		const { unmount } = renderModal();
		fireEvent.click(screen.getByRole('tab', { name: 'Pair a Maestro' }));
		await waitFor(() => {
			expect(screen.getByText('Studio Mac')).toBeInTheDocument();
		});

		fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
		await waitFor(() => {
			expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
		});

		act(() => {
			for (const handler of pairStateHandlers) {
				handler(makePairState({ pairing: { phase: 'finishing' } }));
			}
		});

		expect(screen.getByText('Saving paired station...')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();

		unmount();
		expect(pairCancelMock).not.toHaveBeenCalled();
	});
});
