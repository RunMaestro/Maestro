// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewInstanceModal } from '../../../../renderer/components/NewInstanceModal/NewInstanceModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { usePeerMirrorStore } from '../../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { createMirroredPeer } from '../../../../shared/maestro-lib/client/peer-mirror';
import type { ProviderInfo } from '../../../../shared/maestro-lib/client/types';
import { mockTheme } from '../../../helpers/mockTheme';
import { resetStores } from '../../../helpers';

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeConnectedStation(remoteId: string, name: string) {
	return {
		...createMirroredPeer({
			peerId: `peer-${remoteId}`,
			remoteId,
			name,
			transport: 'paired',
			transportKind: 'tailscale',
		}),
		connection: 'connected' as const,
	};
}

describe('NewInstanceModal station target race guards', () => {
	let previousFederation: typeof window.maestro.federation;
	let previousDetect: typeof window.maestro.agents.detect;
	let previousGetConfig: typeof window.maestro.agents.getConfig;

	beforeEach(() => {
		resetStores(useModalStore, usePeerMirrorStore, useSessionStore);
		usePeerMirrorStore
			.getState()
			.hydrate([
				makeConnectedStation('station-a', 'Station Alpha'),
				makeConnectedStation('station-b', 'Station Beta'),
			]);

		previousFederation = window.maestro.federation;
		previousDetect = window.maestro.agents.detect;
		previousGetConfig = window.maestro.agents.getConfig;
	});

	afterEach(() => {
		window.maestro.federation = previousFederation;
		window.maestro.agents.detect = previousDetect;
		window.maestro.agents.getConfig = previousGetConfig;
		vi.restoreAllMocks();
	});

	const renderModal = (targetStationRemoteId?: string) =>
		render(
			<LayerStackProvider>
				<NewInstanceModal
					isOpen
					onClose={vi.fn()}
					onCreate={vi.fn()}
					theme={mockTheme}
					existingSessions={[]}
					targetStationRemoteId={targetStationRemoteId}
				/>
			</LayerStackProvider>
		);

	const selectTargetMachine = (optionMatcher: RegExp | string) => {
		fireEvent.click(screen.getByLabelText('Target Machine'));
		fireEvent.click(screen.getByRole('option', { name: optionMatcher }));
	};

	it('ignores stale station provider replies after switching from Station A to Station B', async () => {
		const stationAProviders = createDeferred<{ ok: true; providers: ProviderInfo[] }>();
		const stationBProviders = createDeferred<{ ok: true; providers: ProviderInfo[] }>();

		const listProviders = vi.fn(({ remoteId }: { remoteId?: string }) => {
			if (remoteId === 'station-a') return stationAProviders.promise;
			return stationBProviders.promise;
		});
		const listModels = vi.fn().mockResolvedValue({ ok: true, models: [] });

		window.maestro.federation = {
			...previousFederation,
			listProviders,
			listModels,
		} as typeof window.maestro.federation;

		renderModal('station-a');

		await waitFor(
			() => {
				expect(listProviders).toHaveBeenCalledWith({ remoteId: 'station-a' });
			},
			{ interval: 5 }
		);

		// Switch to Station B while Station A's request is still in flight.
		selectTargetMachine(/Station Beta/);

		await waitFor(
			() => {
				expect(listProviders).toHaveBeenCalledWith({ remoteId: 'station-b' });
			},
			{ interval: 5 }
		);

		// Station B responds first.
		await act(async () => {
			stationBProviders.resolve({
				ok: true,
				providers: [{ id: 'codex', name: 'Codex', available: true }],
			});
			await Promise.resolve();
		});

		await waitFor(
			() => {
				expect(screen.getByText('Codex')).toBeInTheDocument();
			},
			{ interval: 5 }
		);

		// Stale Station A reply resolves later and must not replace Station B's providers.
		await act(async () => {
			stationAProviders.resolve({
				ok: true,
				providers: [{ id: 'claude-code', name: 'Claude Code', available: true }],
			});
			await Promise.resolve();
		});

		expect(screen.getByText('Codex')).toBeInTheDocument();
		expect(screen.queryByText('Claude Code')).not.toBeInTheDocument();
	});

	it('ignores stale station model replies after switching from Station A to Station B', async () => {
		const stationAModels = createDeferred<{ ok: true; models: string[] }>();
		const stationBModels = createDeferred<{ ok: true; models: string[] }>();

		const listProviders = vi.fn().mockResolvedValue({
			ok: true,
			providers: [{ id: 'claude-code', name: 'Claude Code', available: true }],
		});
		const listModels = vi.fn(({ remoteId }: { remoteId?: string }) => {
			if (remoteId === 'station-a') return stationAModels.promise;
			return stationBModels.promise;
		});

		window.maestro.federation = {
			...previousFederation,
			listProviders,
			listModels,
		} as typeof window.maestro.federation;

		renderModal('station-a');

		await waitFor(
			() => {
				expect(listModels).toHaveBeenCalledWith({ remoteId: 'station-a' }, 'claude-code', false);
			},
			{ interval: 5 }
		);

		// Switch to Station B while Station A's model query is still pending.
		selectTargetMachine(/Station Beta/);

		await waitFor(
			() => {
				expect(listModels).toHaveBeenCalledWith({ remoteId: 'station-b' }, 'claude-code', false);
			},
			{ interval: 5 }
		);

		// Station B models resolve first.
		await act(async () => {
			stationBModels.resolve({ ok: true, models: ['beta-model-1'] });
			await Promise.resolve();
		});

		await waitFor(
			() => {
				expect(screen.getByLabelText('Station Model')).toBeInTheDocument();
			},
			{ interval: 5 }
		);

		// Stale Station A models resolve later and must not overwrite Station B's models.
		await act(async () => {
			stationAModels.resolve({ ok: true, models: ['alpha-stale-model'] });
			await Promise.resolve();
		});

		fireEvent.click(screen.getByLabelText('Station Model'));
		expect(screen.getByRole('option', { name: 'beta-model-1' })).toBeInTheDocument();
		expect(screen.queryByRole('option', { name: 'alpha-stale-model' })).not.toBeInTheDocument();
	});

	it('invalidates a pending local agent load when switching from This Computer to a station', async () => {
		const localDetect =
			createDeferred<Array<{ id: string; name: string; available: boolean; hidden?: boolean }>>();
		const detectMock = vi.fn(() => localDetect.promise);
		const getConfigMock = vi.fn().mockResolvedValue({});
		window.maestro.agents.detect = detectMock as typeof window.maestro.agents.detect;
		window.maestro.agents.getConfig = getConfigMock as typeof window.maestro.agents.getConfig;

		const listProviders = vi.fn().mockResolvedValue({
			ok: true,
			providers: [{ id: 'codex', name: 'Codex', available: true }],
		});
		const listModels = vi.fn().mockResolvedValue({ ok: true, models: ['station-codex-model'] });

		window.maestro.federation = {
			...previousFederation,
			listProviders,
			listModels,
		} as typeof window.maestro.federation;

		// Open on "This Computer" while local detection is still pending.
		renderModal();

		await waitFor(
			() => {
				expect(detectMock).toHaveBeenCalledTimes(1);
			},
			{ interval: 5 }
		);

		// Switch to Station Alpha before local detection completes.
		selectTargetMachine(/Station Alpha/);

		await waitFor(
			() => {
				expect(screen.getByText('Codex')).toBeInTheDocument();
				expect(screen.getByLabelText('Station Model')).toBeInTheDocument();
			},
			{ interval: 5 }
		);

		// Pending local detect now resolves; it must be ignored and never overwrite station selection.
		await act(async () => {
			localDetect.resolve([{ id: 'claude-code', name: 'Claude Code', available: true }]);
			await Promise.resolve();
		});

		expect(getConfigMock).not.toHaveBeenCalled();
		expect(screen.getByText('Codex')).toBeInTheDocument();
		expect(screen.queryByText('Claude Code')).not.toBeInTheDocument();
		expect(listModels).toHaveBeenCalledTimes(1);
		expect(listModels).toHaveBeenCalledWith({ remoteId: 'station-a' }, 'codex', false);
	});

	it('opens Add Hosted Agent on a paired station without writing it to the SSH config', async () => {
		const station = makeConnectedStation('paired:office', 'Office Mac');
		usePeerMirrorStore.getState().hydrate([
			{
				...station,
				agents: [
					{
						id: 'host-agent',
						name: 'Kensho',
						toolType: 'codex',
						cwd: '/srv/kensho',
						aiTabs: [],
					},
				],
			},
		]);
		useModalStore
			.getState()
			.openModal('newInstance', { duplicatingSessionId: null, presetSource: 'host' });
		const listProviders = vi.fn().mockResolvedValue({
			ok: true,
			providers: [{ id: 'codex', name: 'Codex', available: true }],
		});
		const detectMock = vi.fn().mockResolvedValue([]);
		window.maestro.agents.detect = detectMock as typeof window.maestro.agents.detect;
		window.maestro.federation = {
			...previousFederation,
			listProviders,
			listModels: vi.fn().mockResolvedValue({ ok: true, models: [] }),
		} as typeof window.maestro.federation;

		renderModal();

		const row = await screen.findByTestId('host-agent-row');
		expect(row).toHaveTextContent('Kensho');

		// "New agent on Office Mac" leads to the station form, never to an SSH draft.
		fireEvent.click(screen.getByTestId('host-agent-create-new'));
		expect(screen.getByTestId('new-agent-station-form')).toBeInTheDocument();
		expect(screen.getByLabelText('Working Directory on Office Mac')).toBeInTheDocument();
		expect(detectMock).not.toHaveBeenCalledWith('paired:office');
	});

	it('creates the agent on the station, and keeps the form open with the reason when refused', async () => {
		const createAgent = vi
			.fn()
			.mockResolvedValueOnce({ ok: false, error: 'No such directory' })
			.mockResolvedValueOnce({ ok: true, agent: { id: 'new-agent' } });
		window.maestro.federation = {
			...previousFederation,
			createAgent,
			listProviders: vi.fn().mockResolvedValue({
				ok: true,
				providers: [{ id: 'codex', name: 'Codex', available: true }],
			}),
			listModels: vi.fn().mockResolvedValue({ ok: true, models: [] }),
		} as typeof window.maestro.federation;

		renderModal('station-a');
		await screen.findByText('Codex');
		fireEvent.change(screen.getByLabelText('Agent Name'), { target: { value: 'Builder' } });
		fireEvent.change(screen.getByLabelText('Working Directory on Station Alpha'), {
			target: { value: '/srv/app' },
		});
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }));
		});
		expect(createAgent).toHaveBeenCalledWith(
			{ remoteId: 'station-a' },
			{ name: 'Builder', provider: 'codex', cwd: '/srv/app' }
		);
		expect(screen.getByText('No such directory')).toBeInTheDocument();
		expect(screen.getByLabelText('Agent Name')).toHaveValue('Builder');

		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }));
		});
		expect(screen.getByLabelText('Agent Name')).toHaveValue('');
	});
});
