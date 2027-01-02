import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { QueuedItem, QueuedTurnSettings, Session } from '../../../renderer/types';
import type { CodexAccountAccess } from '../../../shared/codexCyberAccess';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { queuedTurnPills } from '../../../renderer/utils/providerTabSessions';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { QueuedItemEditModal } from '../../../renderer/components/QueuedItemEditModal';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

const lightboxControl = vi.hoisted(() => ({
	mode: 'ok' as 'ok' | 'reject' | 'pending',
	pendingPromise: new Promise<void>(() => {}),
}));

vi.mock('../../../renderer/components/LightboxModal', () => ({
	get LightboxModal() {
		if (lightboxControl.mode === 'reject') {
			throw new Error('Failed to fetch dynamically imported module: LightboxModal');
		}
		return function MockLightboxModal({ image, onClose }: { image: string; onClose: () => void }) {
			if (lightboxControl.mode === 'pending') {
				throw lightboxControl.pendingPromise;
			}
			return (
				<div data-testid="mock-lightbox">
					<span>Viewing {image}</span>
					<button type="button" onClick={onClose}>
						Close lightbox
					</button>
				</div>
			);
		};
	},
}));

const providerControl = vi.hoisted(() => ({
	models: [] as string[],
	codexAccess: null as CodexAccountAccess | null,
}));

vi.mock('../../../renderer/hooks/agent/useAgentModelEffortOptions', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../renderer/hooks/agent/useAgentModelEffortOptions')
	>()),
	useAgentModelEffortOptions: () => ({
		models: providerControl.models,
		codexAccess: providerControl.codexAccess,
		efforts: [],
		defaultModel: undefined,
		defaultEffort: undefined,
		modelStatus: 'discovered',
		effortStatus: 'discovered',
		refreshModels: vi.fn(),
		refreshingModels: false,
	}),
}));

const sampleItem: QueuedItem = {
	id: 'queued-1',
	tabId: 'tab-1',
	type: 'message',
	text: 'Original queued prompt',
	images: ['data:image/png;base64,iVBORw0KGgo='],
	timestamp: 1_700_000_000_000,
};

describe('QueuedItemEditModal lazy lightbox isolation', () => {
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		lightboxControl.mode = 'ok';
		consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		consoleErrorSpy.mockRestore();
		vi.clearAllMocks();
	});

	it('keeps unsaved edits alive when the lazy LightboxModal chunk fails to download and recovers on dismiss/reopen', async () => {
		lightboxControl.mode = 'reject';
		const onClose = vi.fn();
		const onSave = vi.fn().mockResolvedValue({ status: 'saved' });

		renderWithLayerStack(
			<QueuedItemEditModal item={sampleItem} theme={mockTheme} onClose={onClose} onSave={onSave} />
		);

		const textarea = screen.getByPlaceholderText(/Message to send/i) as HTMLTextAreaElement;
		fireEvent.change(textarea, { target: { value: 'Unsaved important edit' } });
		expect(textarea.value).toBe('Unsaved important edit');

		// Trigger lazy LightboxModal load which rejects.
		fireEvent.click(screen.getByTitle('Click to view full size'));

		// Local error fallback appears while QueuedItemEditModal and unsaved edits remain mounted.
		await waitFor(() => {
			expect(
				screen.getByText(/Could not load the image viewer\. Your message edits are safe\./i)
			).toBeInTheDocument();
		});
		expect((screen.getByPlaceholderText(/Message to send/i) as HTMLTextAreaElement).value).toBe(
			'Unsaved important edit'
		);
		expect(onClose).not.toHaveBeenCalled();

		// Dismissing closes the error overlay cleanly without losing edits.
		fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
		expect(screen.queryByRole('dialog', { name: 'Image viewer failed to load' })).toBeNull();
		expect((screen.getByPlaceholderText(/Message to send/i) as HTMLTextAreaElement).value).toBe(
			'Unsaved important edit'
		);

		// Once chunk download recovers, reopening the lightbox succeeds via a fresh retry generation.
		lightboxControl.mode = 'ok';
		fireEvent.click(screen.getByTitle('Click to view full size'));
		await waitFor(() => {
			expect(screen.getByTestId('mock-lightbox')).toBeInTheDocument();
		});
		expect((screen.getByPlaceholderText(/Message to send/i) as HTMLTextAreaElement).value).toBe(
			'Unsaved important edit'
		);
	});

	it('offers a dismissible loading fallback instead of trapping clicks during a slow LightboxModal download', async () => {
		lightboxControl.mode = 'pending';

		renderWithLayerStack(
			<QueuedItemEditModal
				item={sampleItem}
				theme={mockTheme}
				onClose={vi.fn()}
				onSave={vi.fn().mockResolvedValue({ status: 'saved' })}
			/>
		);

		const textarea = screen.getByPlaceholderText(/Message to send/i) as HTMLTextAreaElement;
		fireEvent.change(textarea, { target: { value: 'Draft while loading' } });

		fireEvent.click(screen.getByTitle('Click to view full size'));

		const loadingDialog = await screen.findByRole('dialog', { name: 'Loading image viewer' });
		expect(loadingDialog).toBeInTheDocument();

		// User can cancel out of the slow download cleanly and continue editing.
		fireEvent.click(within(loadingDialog).getByRole('button', { name: 'Cancel' }));
		expect(screen.queryByRole('dialog', { name: 'Loading image viewer' })).toBeNull();
		expect((screen.getByPlaceholderText(/Message to send/i) as HTMLTextAreaElement).value).toBe(
			'Draft while loading'
		);
	});
});

describe('QueuedItemEditModal Daybreak', () => {
	afterEach(() => {
		providerControl.models = [];
		providerControl.codexAccess = null;
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	it('turns Daybreak off for one queued message when its model lacks it', async () => {
		providerControl.models = ['gpt-6-sol', 'gpt-6.3-astra'];
		providerControl.codexAccess = {
			models: [
				{ slug: 'gpt-6-sol', hidden: false, cyberPrograms: ['standard', 'daybreak_blue'] },
				{ slug: 'gpt-6.3-astra', hidden: false, cyberPrograms: ['standard'] },
			],
			daybreakDefault: true,
			defaultModel: 'gpt-6-sol',
			defaultEffort: null,
		};
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({
			id: 'agent-1',
			toolType: 'codex',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		const onSave = vi.fn().mockResolvedValue({ status: 'saved' });
		renderWithLayerStack(
			<QueuedItemEditModal
				item={{ ...sampleItem, turnSettings: { model: 'gpt-6-sol' } }}
				theme={mockTheme}
				onClose={vi.fn()}
				onSave={onSave}
			/>
		);

		fireEvent.click(screen.getByTitle(/^Change model/));
		expect(await screen.findByRole('switch', { name: 'Daybreak' })).toBeChecked();
		fireEvent.click(screen.getByTitle('gpt-6.3-astra'));
		fireEvent.keyDown(screen.getByPlaceholderText(/Message to send/i), {
			key: 'Enter',
			metaKey: true,
		});

		await waitFor(() =>
			expect(onSave).toHaveBeenCalledWith(
				expect.objectContaining({
					turnSettings: {
						model: 'gpt-6.3-astra',
						cyberAccessProgram: 'standard',
						runOn: { type: 'provider' },
					},
				})
			)
		);
	});
});

describe('QueuedItemEditModal model source', () => {
	const QWEN = 'qwen3:latest';
	const DEEPSEEK = 'deepseek-v4.1-flash:cloud';
	const source = { type: 'source' as const, endpointId: 'ep-ollama', model: QWEN };
	const onSource: QueuedTurnSettings = {
		provider: 'claude-code',
		model: 'opus',
		runOn: source,
		routing: { runOn: source },
	};

	beforeEach(() => {
		providerControl.models = ['opus', 'sonnet'];
		useSettingsStore.setState({
			localModelEndpoints: [
				{
					id: 'ep-ollama',
					name: 'Ollama',
					kind: 'ollama',
					baseUrl: 'http://127.0.0.1:11434',
					enabled: true,
				},
			],
		});
		vi.mocked(window.maestro.localModels.endpoints.listModels).mockImplementation(
			async (endpoint) => ({
				ok: true,
				models: typeof endpoint === 'string' ? [] : [{ id: QWEN }, { id: DEEPSEEK }],
			})
		);
	});

	afterEach(() => {
		providerControl.models = [];
		useSettingsStore.setState({ localModelEndpoints: [] });
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	function open(turnSettings: QueuedTurnSettings, agent: Partial<Session> = {}) {
		const tab = createMockAITab({ id: 'tab-1', ...agent.aiTabs?.[0] });
		const session = createMockSession({
			id: 'agent-1',
			toolType: 'claude-code',
			activeTabId: tab.id,
			...agent,
			aiTabs: [tab],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		const onSave = vi.fn().mockResolvedValue({ saved: true });
		renderWithLayerStack(
			<QueuedItemEditModal
				item={{ ...sampleItem, turnSettings }}
				theme={mockTheme}
				onClose={vi.fn()}
				onSave={onSave}
			/>
		);
		return { onSave, session };
	}

	const modelPill = () => document.querySelector('[data-tour="model-selector"] > button')!;

	async function save(onSave: ReturnType<typeof vi.fn>): Promise<QueuedTurnSettings> {
		fireEvent.keyDown(screen.getByPlaceholderText(/Message to send/i), {
			key: 'Enter',
			metaKey: true,
		});
		await waitFor(() => expect(onSave).toHaveBeenCalled());
		return onSave.mock.calls[0][0].turnSettings;
	}

	it('names the frozen source as the card does, and a text edit keeps every frozen field', async () => {
		const { onSave } = open(onSource);
		expect(modelPill()).toHaveTextContent(queuedTurnPills(onSource).runOn!);

		fireEvent.change(screen.getByPlaceholderText(/Message to send/i), {
			target: { value: 'New words' },
		});
		expect(await save(onSave)).toEqual(onSource);
	});

	it.each([
		['a named model', { model: 'sonnet' }, 'sonnet'],
		['Auto', { model: 'auto' }, 'Auto'],
		['the provider default', {}, 'default'],
	])('names %s on the provider', (_name, selection, label) => {
		open({ provider: 'claude-code', runOn: { type: 'provider' }, ...selection });
		expect(modelPill()).toHaveTextContent(label);
	});

	it('names the source an Auto message is headed for, as the card does', () => {
		open({ ...onSource, model: 'auto' });
		expect(modelPill()).toHaveTextContent(`${QWEN} · Ollama`);
	});

	it('runs the message on the provider once a provider model is picked', async () => {
		const { onSave, session } = open(onSource);
		fireEvent.click(modelPill());
		fireEvent.click(await screen.findByTitle('sonnet'));

		expect(modelPill()).toHaveTextContent('sonnet');
		expect(await save(onSave)).toEqual({
			...onSource,
			model: 'sonnet',
			runOn: { type: 'provider' },
			routing: { runOn: { type: 'provider' } },
		});
		expect(useSessionStore.getState().sessions).toEqual([session]);
	});

	it('moves only this message to a source picked in the menu, and off Auto', async () => {
		const { onSave, session } = open({
			provider: 'claude-code',
			model: 'auto',
			runOn: { type: 'provider' },
		});
		fireEvent.click(modelPill());
		await waitFor(() => expect(screen.getAllByTestId('model-source-option')).toHaveLength(2));
		fireEvent.click(
			screen
				.getAllByTestId('model-source-option')
				.find((row) => row.dataset.value === `ep-ollama:${DEEPSEEK}`)!
		);

		const saved = await save(onSave);
		expect(saved.model).toBeUndefined();
		expect(saved.runOn).toMatchObject({ type: 'source', model: DEEPSEEK });
		// The tab and the agent are untouched.
		expect(useSessionStore.getState().sessions).toEqual([session]);
	});

	it('lets a pick leave the source where no source can be offered', async () => {
		const { onSave } = open(onSource, {
			sessionSshRemoteConfig: { enabled: true, remoteId: 'box' },
		});
		fireEvent.click(modelPill());
		expect(screen.queryByText(/overrides named provider models/)).toBeNull();
		fireEvent.click(await screen.findByTitle('sonnet'));
		expect((await save(onSave)).runOn).toEqual({ type: 'provider' });
	});
});
