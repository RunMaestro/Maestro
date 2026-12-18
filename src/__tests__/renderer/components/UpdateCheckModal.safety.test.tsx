import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { UpdateCheckModal } from '../../../renderer/components/UpdateCheckModal';
import { createMockTheme } from '../../helpers/mockTheme';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import {
	resetAutoRunRestartTrackingForTests,
	trackAutoRunLaunch,
} from '../../../renderer/services/autoRunRestartResume';

if (!(window.maestro as any).updates) {
	(window.maestro as any).updates = {
		check: vi.fn(),
		download: vi.fn(),
		listRollbackTargets: vi.fn(),
		rollback: vi.fn(),
		install: vi.fn(),
		getStatus: vi.fn(),
		onStatus: vi.fn(() => vi.fn()),
	};
}
(globalThis as any).__APP_VERSION__ = '1.0.0';

vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => (
		<div data-testid="react-markdown">{children}</div>
	),
}));

vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn(() => 'layer-123'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

const updateAvailableResult = {
	currentVersion: '1.0.0',
	latestVersion: '1.1.0',
	updateAvailable: true,
	assetsReady: true,
	versionsBehind: 1,
	releases: [
		{
			tag_name: 'v1.1.0',
			name: 'Version 1.1.0',
			body: 'Release notes',
			html_url: 'https://github.com/RunMaestro/Maestro/releases/tag/v1.1.0',
			published_at: '2024-01-15T12:00:00Z',
		},
	],
	releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
};

describe('UpdateCheckModal Auto Run save-before-restart safety', () => {
	const startResumableRun = () => {
		trackAutoRunLaunch(
			'agent-a',
			{ documents: [], prompt: '', loopEnabled: false },
			'/project/playbooks'
		);
		useBatchStore.setState({
			batchRunStates: { 'agent-a': { ...DEFAULT_BATCH_STATE, isRunning: true } },
		});
	};

	const renderDownloaded = async () => {
		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
		});
		statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		await waitFor(() => {
			expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		});
	};

	beforeEach(() => {
		vi.clearAllMocks();
		(window.maestro as any).updates.check = vi.fn().mockResolvedValue(updateAvailableResult);
		(window.maestro.updates.install as any).mockReset();
		vi.mocked(window.maestro.autorun.saveRestartResume).mockReset().mockResolvedValue(1);
	});

	afterEach(() => {
		resetAutoRunRestartTrackingForTests();
		useBatchStore.setState({ batchRunStates: {} });
		vi.restoreAllMocks();
	});

	it('saves the run, then restarts, when the user restarts and resumes', async () => {
		startResumableRun();
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		expect(screen.getByText('Auto Run will resume')).toBeInTheDocument();
		expect(window.maestro.updates.install).not.toHaveBeenCalled();

		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalled();
		});
		const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
		expect(entries.map((e) => e.sessionId)).toEqual(['agent-a']);
	});

	it('does not restart when the run could not be saved', async () => {
		vi.mocked(window.maestro.autorun.saveRestartResume).mockRejectedValue(new Error('disk full'));
		startResumableRun();
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.autorun.saveRestartResume).toHaveBeenCalled();
		});
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run').closest('button')).not.toBeDisabled();
		});
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
	});
});
