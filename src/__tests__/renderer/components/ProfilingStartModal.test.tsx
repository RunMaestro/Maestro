/**
 * @file ProfilingStartModal.test.tsx
 * @description The Start Performance Profiling dialog: where it opens (last
 * choice, else the agent named Maestro, else unchecked), what it starts the
 * recording with, that it remembers the choice, and that Enter starts while
 * Escape cancels.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../renderer/services/profilingCapture', () => ({
	startProfilingRecording: vi.fn().mockResolvedValue(true),
}));

import { ProfilingStartModal } from '../../../renderer/components/ProfilingStartModal';
import { startProfilingRecording } from '../../../renderer/services/profilingCapture';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { createMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';

function renderModal(onClose = vi.fn()) {
	render(
		<LayerStackProvider>
			<ProfilingStartModal theme={mockTheme} onClose={onClose} />
		</LayerStackProvider>
	);
	return onClose;
}

const sendBox = () => screen.getByTestId('profiling-start-send') as HTMLInputElement;
const startButton = () => screen.getByRole('button', { name: 'Start' });

describe('ProfilingStartModal', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		(window as any).maestro = {
			...(window as any).maestro,
			settings: { ...(window as any).maestro?.settings, set: vi.fn() },
		};
		useSettingsStore.setState({ profilingStartChoice: null });
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'docs', name: 'Docs' }),
				createMockSession({ id: 'maestro', name: '🎼 Maestro' }),
				createMockSession({ id: 'shell', name: 'Shell', toolType: 'terminal' }),
			],
		});
	});

	it('opens on 1m with the agent named Maestro picked, and starts with them', async () => {
		const onClose = renderModal();

		expect(sendBox().checked).toBe(true);
		expect(screen.getByTestId('profiling-start-agent').textContent).toContain('🎼 Maestro');

		fireEvent.click(startButton());

		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(startProfilingRecording).toHaveBeenCalledWith({
			maxDurationMs: 60_000,
			sendTo: { agentId: 'maestro', agentName: '🎼 Maestro' },
		});
		expect(useSettingsStore.getState().profilingStartChoice).toEqual({
			maxDuration: '1m',
			sendTo: true,
			agentId: 'maestro',
		});
	});

	it('starts unchecked with no Maestro agent, and sends nothing', async () => {
		useSessionStore.setState({ sessions: [createMockSession({ id: 'docs', name: 'Docs' })] });
		renderModal();

		expect(sendBox().checked).toBe(false);
		fireEvent.click(startButton());

		await waitFor(() =>
			expect(startProfilingRecording).toHaveBeenCalledWith({ maxDurationMs: 60_000, sendTo: null })
		);
	});

	it('opens on the last choice and honors a new duration', async () => {
		useSettingsStore.setState({
			profilingStartChoice: { maxDuration: '5m', sendTo: true, agentId: 'docs' },
		});
		renderModal();

		expect(screen.getByTestId('profiling-start-agent').textContent).toContain('Docs');
		fireEvent.click(screen.getByRole('radio', { name: /Buffer full/ }));
		fireEvent.click(startButton());

		await waitFor(() =>
			expect(startProfilingRecording).toHaveBeenCalledWith({
				maxDurationMs: null,
				sendTo: { agentId: 'docs', agentName: 'Docs' },
			})
		);
	});

	it('starts on Enter', async () => {
		renderModal();

		fireEvent.keyDown(sendBox(), { key: 'Enter' });

		await waitFor(() => expect(startProfilingRecording).toHaveBeenCalledTimes(1));
	});

	it('cancels on Escape without starting', () => {
		const onClose = renderModal();

		fireEvent.keyDown(window, { key: 'Escape' });

		expect(onClose).toHaveBeenCalled();
		expect(startProfilingRecording).not.toHaveBeenCalled();
	});

	it('keeps the dialog open when the recording refuses to start', async () => {
		vi.mocked(startProfilingRecording).mockResolvedValueOnce(false);
		const onClose = renderModal();

		fireEvent.click(startButton());

		await waitFor(() => expect(startProfilingRecording).toHaveBeenCalled());
		expect(onClose).not.toHaveBeenCalled();
		expect((startButton() as HTMLButtonElement).disabled).toBe(false);
	});
});
