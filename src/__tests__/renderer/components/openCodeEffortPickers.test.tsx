import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { BatchRunnerModalContent } from '../../../renderer/components/BatchRunnerModalContent';
import { ModelEffortModal } from '../../../renderer/components/ModelEffortModal';
import { QueuedItemEditModal } from '../../../renderer/components/QueuedItemEditModal';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useTabStore } from '../../../renderer/stores/tabStore';
import type { QueuedItem } from '../../../renderer/types';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

/**
 * OpenCode's effort levels belong to the chosen model, so every picker re-reads
 * them when the model changes. A saved level must survive a model that lacks it.
 */
describe('OpenCode effort pickers', () => {
	const setTabModel = vi.fn();
	const setTabEffort = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(window.maestro.agents.getConfig).mockResolvedValue({});
		useTabStore.setState({ setTabModel, setTabEffort });
	});

	afterEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		vi.mocked(window.maestro.agents.getModels).mockReset().mockResolvedValue([]);
		vi.mocked(window.maestro.agents.getConfigOptions).mockReset().mockResolvedValue([]);
	});

	describe('the Model & Effort modal', () => {
		const LEVELS: Record<string, string[]> = {
			'a/ergo': ['', 'low', 'max'],
			'b/plain': [],
			'c/nano': ['', 'high'],
		};

		/** Open on `a/ergo` at `max`; `answers` holds back the levels of a model until released. */
		async function openOnErgo(answers: Record<string, Promise<void>> = {}) {
			vi.mocked(window.maestro.agents.getModels).mockResolvedValue(Object.keys(LEVELS));
			vi.mocked(window.maestro.agents.getConfigOptions).mockImplementation(
				async (_agentId, key, _force, model = '') => {
					await answers[model];
					return key === 'reasoningEffort' ? (LEVELS[model] ?? []) : [];
				}
			);
			const tab = createMockAITab({ id: 'tab-1', customModel: 'a/ergo', customEffort: 'max' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'opencode',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			renderWithLayerStack(<ModelEffortModal theme={mockTheme} tabId="tab-1" onClose={vi.fn()} />);
			await screen.findByText('low');
		}
		const press = (key: string) =>
			fireEvent.keyDown(screen.getByTestId('model-effort-surface'), { key });

		it('keeps the saved effort when the newly chosen model does not list it', async () => {
			await openOnErgo();
			press('ArrowDown');
			await waitFor(() => expect(screen.queryByText('max')).toBeNull());
			press('Enter');

			expect(setTabModel).toHaveBeenCalledWith('tab-1', 'b/plain');
			expect(setTabEffort).not.toHaveBeenCalled();
		});

		it('saves a level picked for the chosen model, and clears on default', async () => {
			await openOnErgo();
			press('ArrowLeft');
			press('Enter');
			expect(setTabEffort).toHaveBeenLastCalledWith('tab-1', 'low');

			press('ArrowLeft');
			press('Enter');
			expect(setTabEffort).toHaveBeenLastCalledWith('tab-1', undefined);
		});

		it('does not save a picked level while the new model is still loading', async () => {
			await openOnErgo({ 'b/plain': new Promise(() => {}) });
			press('ArrowLeft'); // low, picked for a/ergo
			press('ArrowDown'); // b/plain, whose levels never arrive
			press('Enter');

			expect(setTabModel).toHaveBeenCalledWith('tab-1', 'b/plain');
			expect(setTabEffort).not.toHaveBeenCalled();
		});

		it('checks a picked level against the list that arrived last', async () => {
			// Same number of levels, so a callback keyed on the count would go stale.
			LEVELS['b/plain'] = ['', 'high', 'xhigh'];
			await openOnErgo();
			press('ArrowDown');
			await screen.findByText('xhigh');
			press('ArrowRight');
			press('Enter');
			expect(setTabEffort).toHaveBeenCalledWith('tab-1', 'high');
		});
	});

	it('keeps an Auto Run pick while the levels of a newly picked model load', async () => {
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'session-1', toolType: 'opencode' })],
			activeSessionId: 'session-1',
		});
		vi.mocked(window.maestro.agents.getModels).mockResolvedValue(['a/ergo', 'b/nano', 'c/plain']);
		vi.mocked(window.maestro.agents.getConfigOptions).mockImplementation(
			async (_agentId, key, _force, model) =>
				key === 'reasoningEffort' && model && model !== 'c/plain' ? ['', 'low', 'high'] : []
		);
		renderWithLayerStack(
			<BatchRunnerModalContent
				theme={mockTheme}
				onClose={vi.fn()}
				onGo={vi.fn()}
				onSave={vi.fn()}
				showConfirmation={vi.fn()}
				folderPath="/path/to/folder"
				presetDocuments={['test-doc']}
				allDocuments={['test-doc']}
				getDocumentTaskCount={vi.fn().mockResolvedValue(5)}
				onRefreshDocuments={vi.fn().mockResolvedValue(undefined)}
				sessionId="session-1"
				sessionCwd="/path/to/project"
			/>
		);
		const pickModel = (model: string) =>
			fireEvent.change(screen.getByLabelText('Model for this run'), {
				target: { value: `provider:${model}` },
			});
		await screen.findByLabelText('Model for this run');

		pickModel('a/ergo');
		fireEvent.change(await screen.findByLabelText('Reasoning effort for this run'), {
			target: { value: 'high' },
		});
		pickModel('b/nano');
		expect(await screen.findByLabelText('Reasoning effort for this run')).toHaveValue('high');

		pickModel('c/plain');
		await waitFor(() =>
			expect(screen.queryByLabelText('Reasoning effort for this run')).not.toBeInTheDocument()
		);
		pickModel('a/ergo');
		expect(await screen.findByLabelText('Reasoning effort for this run')).toHaveValue('');
	});

	describe('the queued message editor', () => {
		function renderQueued(
			turnSettings: QueuedItem['turnSettings'],
			agent: { customModel?: string; customEffort?: string }
		) {
			vi.mocked(window.maestro.agents.getModels).mockResolvedValue(['synthetic/ergo']);
			vi.mocked(window.maestro.agents.getConfigOptions).mockImplementation(async (_agentId, key) =>
				key === 'reasoningEffort' ? ['', 'low'] : []
			);
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'agent-1',
						toolType: 'opencode',
						aiTabs: [createMockAITab({ id: 'tab-1' })],
						...agent,
					}),
				],
				activeSessionId: 'agent-1',
			});
			renderWithLayerStack(
				<QueuedItemEditModal
					item={{
						id: 'q1',
						timestamp: 0,
						tabId: 'tab-1',
						type: 'message',
						text: 'hi',
						turnSettings,
					}}
					theme={mockTheme}
					sessionId="agent-1"
					onClose={vi.fn()}
					onSave={vi.fn()}
				/>
			);
		}

		it('keeps the live agent model and effort out of a message', async () => {
			renderQueued(
				{ model: 'synthetic/ergo' },
				{ customModel: 'ollama/live', customEffort: 'max' }
			);
			fireEvent.click(await screen.findByTitle('Change effort level'));
			expect(await screen.findByText('low')).toBeInTheDocument();
			expect(screen.queryByText('max')).toBeNull();
		});

		it('reads the provider default levels when a message names no model', async () => {
			renderQueued({}, { customModel: 'ollama/live' });
			await screen.findByTitle('Change model');
			const asked = vi.mocked(window.maestro.agents.getConfigOptions).mock.calls;
			expect(asked.length).toBeGreaterThan(0);
			expect(asked.every(([, , , model]) => model === undefined)).toBe(true);
		});
	});
});
