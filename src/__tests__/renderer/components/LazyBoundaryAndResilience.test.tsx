import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { LazyBoundary, createRetryableLazy } from '../../../renderer/components/LazyBoundary';
import { DeleteAgentConfirmModal } from '../../../renderer/components/DeleteAgentConfirmModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { ipcCache } from '../../../renderer/services/ipcWrapper';
import { WEB_BRIDGE_STATE_EVENT } from '../../../shared/bridgeError';
import type { Theme } from '../../../renderer/types';

const testTheme: Theme = {
	id: 'test-theme',
	name: 'Test Theme',
	mode: 'dark',
	colors: {
		bgMain: '#1e1e1e',
		bgSidebar: '#252526',
		bgActivity: '#333333',
		textMain: '#d4d4d4',
		textDim: '#808080',
		accent: '#007acc',
		accentDim: '#007acc80',
		accentText: '#ffffff',
		accentForeground: '#ffffff',
		border: '#404040',
		error: '#f14c4c',
		warning: '#cca700',
		success: '#89d185',
	},
};

describe('LazyBoundary + createRetryableLazy recovery', () => {
	const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

	beforeEach(() => {
		(window as any).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
	});

	afterEach(() => {
		delete (window as any).__MAESTRO_BRIDGE_STATE__;
		consoleErrorSpy.mockClear();
	});

	it('retries a fresh dynamic import on reconnect after an offline chunk failure on initial mount', async () => {
		let attempts = 0;
		const FlakyView = createRetryableLazy(async () => {
			attempts += 1;
			if (attempts === 1) {
				throw new Error('Failed to fetch dynamically imported module');
			}
			return {
				default: () => <div data-testid="recovered-lazy">Recovered Terminal</div>,
			};
		});

		render(
			<LazyBoundary
				fallback={<div>Loading...</div>}
				errorFallback={<div data-testid="lazy-offline-fallback">Offline fallback</div>}
			>
				<FlakyView />
			</LazyBoundary>
		);

		await waitFor(() => {
			expect(screen.getByTestId('lazy-offline-fallback')).toBeInTheDocument();
		});
		expect(attempts).toBe(1);

		await act(async () => {
			(window as any).__MAESTRO_BRIDGE_STATE__ = 'connected';
			window.dispatchEvent(new Event(WEB_BRIDGE_STATE_EVENT));
		});

		await waitFor(() => {
			expect(screen.getByTestId('recovered-lazy')).toHaveTextContent('Recovered Terminal');
		});
		expect(attempts).toBe(2);
	});
});

describe('DeleteAgentConfirmModal fail-closed host guard', () => {
	const prevSettings = useSettingsStore.getState();

	beforeEach(() => {
		useSettingsStore.setState({
			encoreFeatures: {
				...prevSettings.encoreFeatures,
				ompWorkbench: true,
			},
			ompWorkbenchSettings: {
				...prevSettings.ompWorkbenchSettings,
				deletePathGuards: true,
			},
		});
	});

	afterEach(() => {
		useSettingsStore.setState({
			encoreFeatures: prevSettings.encoreFeatures,
			ompWorkbenchSettings: prevSettings.ompWorkbenchSettings,
		});
		vi.restoreAllMocks();
	});

	it('disables directory erasure while host check is pending and fails closed on bridge error', async () => {
		let rejectCheck!: (err: Error) => void;
		const checkDeletePath = vi.fn(
			() =>
				new Promise<never>((_resolve, reject) => {
					rejectCheck = reject;
				})
		);
		const origOmpWorkbench = (window as any).maestro?.ompWorkbench;
		(window as any).maestro = {
			...(window as any).maestro,
			ompWorkbench: {
				...(origOmpWorkbench ?? {}),
				checkDeletePath,
			},
		};

		try {
			render(
				<LayerStackProvider>
					<DeleteAgentConfirmModal
						theme={testTheme}
						agentName="WorktreeAgent"
						workingDirectory="/tmp/maestro-worktree-123"
						isWorktreeChild={true}
						onConfirm={vi.fn()}
						onConfirmAndErase={vi.fn()}
						onClose={vi.fn()}
					/>
				</LayerStackProvider>
			);

			// While host verdict is pending, directory erase button must NOT be offered.
			expect(
				screen.queryByRole('button', { name: 'Agent + Working Directory' })
			).not.toBeInTheDocument();
			expect(screen.getByTestId('delete-directory-guard-banner')).toHaveTextContent(
				/Verifying working directory safety/i
			);

			// If the bridge rejects, the modal must stay fail-closed.
			await act(async () => {
				rejectCheck(new Error('bridge disconnected'));
			});

			await waitFor(() => {
				expect(screen.getByTestId('delete-directory-guard-banner')).toHaveTextContent(
					/Could not verify working directory safety/i
				);
			});
			expect(
				screen.queryByRole('button', { name: 'Agent + Working Directory' })
			).not.toBeInTheDocument();
		} finally {
			if ((window as any).maestro) {
				(window as any).maestro.ompWorkbench = origOmpWorkbench;
			}
		}
	});
});

describe('ipcCache stale in-flight invalidation guard', () => {
	beforeEach(() => {
		ipcCache.clear();
	});

	it('does not write a stale invalidated in-flight response into cache', async () => {
		let resolveFirst!: (val: string) => void;
		const firstPromise = new Promise<string>((resolve) => {
			resolveFirst = resolve;
		});

		const pendingFirst = ipcCache.getOrFetch('test-key', () => firstPromise, 60_000);
		ipcCache.invalidate('test-key');

		const secondResult = await ipcCache.getOrFetch('test-key', async () => 'fresh-value', 60_000);
		expect(secondResult).toBe('fresh-value');

		resolveFirst('stale-value');
		await pendingFirst;

		const cached = await ipcCache.getOrFetch('test-key', async () => 'should-not-run', 60_000);
		expect(cached).toBe('fresh-value');
	});
});
