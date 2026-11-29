/// <reference types="@testing-library/jest-dom/vitest" />
/**
 * Tests for QueuedItemEditModal keyboard handling.
 *
 * Cmd/Ctrl+Enter saves and closes from anywhere in the modal body, including
 * the textarea where plain Enter must stay a newline.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { QueuedItemEditModal } from '../../../renderer/components/QueuedItemEditModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../helpers/mockTheme';
import type { QueuedItem, Session } from '../../../renderer/types';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { resetStore } from '../../helpers/resetStores';
import type { AgentDiscoveryRequest, AgentDiscoveryResult } from '../../../shared/types';

const originalMaestro = window.maestro;
beforeEach(() => resetStore(useSessionStore));
afterEach(() => {
	cleanup();
	window.maestro = originalMaestro;
});

function setup(overrides: Partial<QueuedItem> = {}) {
	const item: QueuedItem = {
		id: 'q1',
		timestamp: 0,
		tabId: 'tab-1',
		type: 'message',
		text: 'a queued message',
		...overrides,
	};
	const onSave = vi.fn(async () => ({ saved: true as const }));
	const onClose = vi.fn();
	render(
		<LayerStackProvider>
			<QueuedItemEditModal item={item} theme={mockTheme} onClose={onClose} onSave={onSave} />
		</LayerStackProvider>
	);
	return { onSave, onClose, textarea: screen.getByPlaceholderText('Message to send…') };
}

describe('QueuedItemEditModal keyboard', () => {
	it('saves and closes on Cmd+Enter from the textarea', async () => {
		const { onSave, onClose, textarea } = setup();
		fireEvent.change(textarea, { target: { value: 'edited text' } });
		fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
		expect(onSave).toHaveBeenCalledWith({ text: 'edited text', images: [], turnSettings: {} });
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	it('saves on Ctrl+Enter for Windows and Linux', () => {
		const { onSave, textarea } = setup();
		fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
		expect(onSave).toHaveBeenCalledWith({
			text: 'a queued message',
			images: [],
			turnSettings: {},
		});
	});

	it('leaves Cmd+Enter to the input method during an IME composition', () => {
		const { onSave, onClose, textarea } = setup();
		for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
			expect(fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true, ...ime })).toBe(true);
		}
		expect(onSave).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});

	it('leaves plain Enter alone so it inserts a newline', () => {
		const { onSave, onClose, textarea } = setup();
		fireEvent.keyDown(textarea, { key: 'Enter' });
		expect(onSave).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});

	it('does not save an empty message on Cmd+Enter', () => {
		const { onSave, onClose, textarea } = setup({ text: '' });
		fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
		expect(onSave).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});
});

describe('QueuedItemEditModal focus', () => {
	// Regression: Modal auto-focuses on mount inside a requestAnimationFrame, and
	// with no initialFocusRef it focuses its own overlay container. That frame
	// lands AFTER the modal body's own effect, so a locally-focused textarea was
	// silently handed back to a div one frame later and Cmd+Shift+E dropped the
	// user on a surface that swallowed every keystroke.
	it('lands focus in the textarea with the caret at the end', async () => {
		const { textarea } = setup();
		await waitFor(() => expect(document.activeElement).toBe(textarea));
		expect((textarea as HTMLTextAreaElement).selectionStart).toBe('a queued message'.length);
		expect((textarea as HTMLTextAreaElement).selectionEnd).toBe('a queued message'.length);
	});
});

/**
 * Per-message model + effort override.
 *
 * Effort is provider-shaped - Claude Code exposes `effort` (thinking levels),
 * Codex exposes `reasoningEffort` - so these assert the modal offers the
 * options belonging to THAT agent's provider rather than a hardcoded list.
 */
describe('QueuedItemEditModal model + effort override', () => {
	const AGENT_OPTIONS: Record<string, { models: string[]; effort: string[]; reasoning: string[] }> =
		{
			'claude-code': {
				models: ['opus', 'sonnet'],
				effort: ['think', 'ultrathink'],
				reasoning: [],
			},
			codex: {
				models: ['gpt-5-codex'],
				effort: [],
				reasoning: ['low', 'high'],
			},
			opencode: {
				models: ['opencode/kimi-k2.5-free'],
				effort: [],
				reasoning: [],
			},
		};

	function mockAgentsApi(status: AgentDiscoveryResult['status'] = 'discovered') {
		(window as unknown as { maestro: unknown }).maestro = {
			agents: {
				getModels: vi.fn((id: string | AgentDiscoveryRequest) =>
					Promise.resolve(
						typeof id === 'string'
							? (AGENT_OPTIONS[id]?.models ?? [])
							: { status, options: ['queued-grok-model'] }
					)
				),
				getConfigOptions: vi.fn((id: string | AgentDiscoveryRequest, key: string) =>
					Promise.resolve(
						typeof id !== 'string'
							? { status, options: ['queued-effort'] }
							: key === 'effort'
								? (AGENT_OPTIONS[id]?.effort ?? [])
								: (AGENT_OPTIONS[id]?.reasoning ?? [])
					)
				),
				getConfig: vi.fn(() => Promise.resolve({})),
				onModelsRefreshed: vi.fn(() => () => {}),
			},
		};
	}

	function renderWithSession(
		toolType: string,
		item: Partial<QueuedItem> = {},
		sessionOverrides: Partial<Session> = {},
		status: AgentDiscoveryResult['status'] = 'discovered',
		modalProps: { showTurnSettings?: boolean; allowImages?: boolean } = {}
	): { onSave: ReturnType<typeof vi.fn> } {
		mockAgentsApi(status);
		useSessionStore.setState({
			sessions: [
				{
					...createMockSession({ id: 'agent-1', toolType: toolType as never, ...sessionOverrides }),
					aiTabs: [{ ...createMockAITab({ id: 'tab-1' }) }],
					executionQueue: [],
					...sessionOverrides,
				} as never,
			],
			activeSessionId: 'agent-1',
		} as never);

		const queued: QueuedItem = {
			id: 'q1',
			timestamp: 0,
			tabId: 'tab-1',
			type: 'message',
			text: 'a queued message',
			...item,
		};
		const onSave = vi.fn(async () => ({ saved: true as const }));
		render(
			<LayerStackProvider>
				<QueuedItemEditModal
					item={queued}
					theme={mockTheme}
					sessionId="agent-1"
					onClose={vi.fn()}
					onSave={onSave}
					{...modalProps}
				/>
			</LayerStackProvider>
		);
		return { onSave };
	}

	it('edits the captured provider even after the target tab switches', async () => {
		const { onSave } = renderWithSession('claude-code', {
			turnSettings: { provider: 'codex', model: 'gpt-5-codex', effort: 'high' },
		});
		await screen.findByTitle('Change model');
		expect(window.maestro.agents.getModels).toHaveBeenCalledWith('codex', false, undefined);
		fireEvent.click(screen.getByTitle('Change effort level'));
		expect(screen.getByText('low')).toBeInTheDocument();
		expect(screen.queryByText('ultrathink')).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(onSave).toHaveBeenCalledWith(
			expect.objectContaining({
				turnSettings: { provider: 'codex', model: 'gpt-5-codex', effort: 'high' },
			})
		);
	});

	it('offers Claude Code models and thinking levels for a claude-code agent', async () => {
		renderWithSession('claude-code');
		// The pills render once the provider probe resolves.
		await waitFor(() => expect(screen.getByTitle('Change model')).toBeInTheDocument());

		fireEvent.click(screen.getByTitle('Change model'));
		expect(screen.getByText('opus')).toBeInTheDocument();
		expect(screen.getByText('sonnet')).toBeInTheDocument();
		// Codex's model must not be offered on a Claude agent.
		expect(screen.queryByText('gpt-5-codex')).not.toBeInTheDocument();

		fireEvent.click(screen.getByTitle('Change effort level'));
		expect(screen.getByText('think')).toBeInTheDocument();
		expect(screen.getByText('ultrathink')).toBeInTheDocument();
		// Codex's reasoning efforts must not appear on a Claude agent.
		expect(screen.queryByText('high')).not.toBeInTheDocument();
	});

	it('offers Codex models and reasoning efforts for a codex agent', async () => {
		renderWithSession('codex');
		await waitFor(() => expect(screen.getByTitle('Change model')).toBeInTheDocument());

		fireEvent.click(screen.getByTitle('Change model'));
		expect(screen.getByText('gpt-5-codex')).toBeInTheDocument();
		expect(screen.queryByText('opus')).not.toBeInTheDocument();

		// Codex exposes `reasoningEffort`, not `effort` - the probe has to fall
		// through to the second key or this pill would not render at all.
		fireEvent.click(screen.getByTitle('Change effort level'));
		expect(screen.getByText('high')).toBeInTheDocument();
		expect(screen.getByText('low')).toBeInTheDocument();
		// Claude's thinking levels must not appear on a Codex agent.
		expect(screen.queryByText('ultrathink')).not.toBeInTheDocument();
	});

	it('writes the picked model and effort into the saved patch', async () => {
		const { onSave } = renderWithSession('claude-code');
		await waitFor(() => expect(screen.getByTitle('Change model')).toBeInTheDocument());

		fireEvent.click(screen.getByTitle('Change model'));
		fireEvent.click(screen.getByText('opus'));
		fireEvent.click(screen.getByTitle('Change effort level'));
		fireEvent.click(screen.getByText('ultrathink'));

		fireEvent.keyDown(screen.getByPlaceholderText('Message to send…'), {
			key: 'Enter',
			metaKey: true,
		});
		expect(onSave).toHaveBeenCalledWith(
			expect.objectContaining({
				turnSettings: expect.objectContaining({
					provider: 'claude-code',
					model: 'opus',
					effort: 'ultrathink',
					runOn: { type: 'provider' },
				}),
			})
		);
	});

	it('clears an override back to the agent default', async () => {
		const { onSave } = renderWithSession('claude-code', {
			turnSettings: { model: 'sonnet', effort: 'think' },
		});
		await waitFor(() => expect(screen.getByTitle('Change model')).toBeInTheDocument());

		fireEvent.click(screen.getByTitle('Change model'));
		fireEvent.click(screen.getByText('(default)'));

		fireEvent.keyDown(screen.getByPlaceholderText('Message to send…'), {
			key: 'Enter',
			metaKey: true,
		});
		// `model` must be absent, not left at 'sonnet' - the whole point of the
		// patch carrying a full turnSettings object.
		expect(onSave).toHaveBeenCalledWith(
			expect.objectContaining({ turnSettings: { model: undefined, effort: 'think' } })
		);
	});

	it('hides the turn pills and Add image for a group chat message', async () => {
		const { onSave } = renderWithSession('claude-code', {}, {}, 'discovered', {
			showTurnSettings: false,
			allowImages: false,
		});
		// Give the provider probe the chance to draw pills it must not draw.
		await act(async () => {});

		expect(screen.queryByTitle('Change model')).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /Add image/ })).not.toBeInTheDocument();
		fireEvent.keyDown(screen.getByPlaceholderText('Message to send…'), {
			key: 'Enter',
			metaKey: true,
		});
		expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ text: 'a queued message' }));
	});

	it('keeps Add image and the turn pills on one row, pills right-justified', async () => {
		renderWithSession('claude-code');
		await waitFor(() => expect(screen.getByTitle('Change model')).toBeInTheDocument());

		// Both controls hang off the same flex row: the button first, the pills
		// pushed to the far edge by `ml-auto`. Stacking them again would put the
		// button on its own line and leave the pills flush left.
		const row = screen.getByRole('button', { name: /Add image/ }).parentElement!;
		expect(row.className).toContain('flex');
		const pillGroup = screen.getByTitle('Change model').closest('.ml-auto');
		expect(pillGroup).not.toBeNull();
		expect(pillGroup!.parentElement).toBe(row);
	});

	// Auto is a model choice like any other here: offered for an agent it can
	// act on, and stored on the item as the word, never as what it would come to.
	describe('the Auto model choice', () => {
		const save = () =>
			fireEvent.keyDown(screen.getByPlaceholderText('Message to send…'), {
				key: 'Enter',
				metaKey: true,
			});

		beforeEach(() => {
			// The shipped defaults: no harness tier overrides, the model router off.
			useSettingsStore.setState({
				harnessTierDefaults: {},
				localModelAssignments: {},
				localModelEndpoints: [],
			});
		});

		it('offers Auto for a claude-code agent and writes the word into the patch', async () => {
			const { onSave } = renderWithSession('claude-code');
			await waitFor(() => expect(screen.getByTitle('Change model')).toBeInTheDocument());

			fireEvent.click(screen.getByTitle('Change model'));
			const row = screen.getByText('Auto').closest('button')!;
			expect(row.getAttribute('title')).toContain(
				'Auto: picks the model and the effort for each turn.'
			);
			fireEvent.click(row);

			save();
			expect(onSave).toHaveBeenCalledWith(
				expect.objectContaining({ turnSettings: expect.objectContaining({ model: 'auto' }) })
			);
		});

		it('offers no Auto for an agent it would change nothing for', async () => {
			// OpenCode has no effort ladder Maestro can name, and none of this
			// agent's tiers is mapped to a model.
			renderWithSession('opencode');
			await waitFor(() => expect(screen.getByTitle('Change model')).toBeInTheDocument());

			fireEvent.click(screen.getByTitle('Change model'));
			expect(screen.getByText('opencode/kimi-k2.5-free')).toBeInTheDocument();
			expect(screen.queryByText('Auto')).not.toBeInTheDocument();
		});

		it('seeds an item from before the capture with the word when its agent is on Auto', async () => {
			// The selection, not a resolution of it: the item is still Auto when it
			// is saved, so it is routed for what it says when it is dispatched.
			const { onSave } = renderWithSession(
				'claude-code',
				{},
				{ customModel: 'auto', customEffort: 'think' }
			);
			await waitFor(() => expect(screen.getByText('Auto')).toBeInTheDocument());
			// The pill says what Auto does in place of the plain "Change model".
			expect(screen.getByText('Auto').closest('button')!.getAttribute('title')).toMatch(
				/^Auto: picks the model and the effort for each turn\./
			);

			save();
			expect(onSave).toHaveBeenCalledWith(
				expect.objectContaining({
					turnSettings: expect.objectContaining({
						provider: 'claude-code',
						model: 'auto',
						effort: 'think',
						runOn: { type: 'provider' },
					}),
				})
			);
		});

		it('keeps the answer the router gave an item it does not change', () => {
			const route = { tier: 'low', effort: 'low', engine: 'Embedding router', calibrated: false };
			const { onSave } = renderWithSession('claude-code', {
				turnSettings: { model: 'auto', effort: 'think', route } as never,
			});

			save();
			expect(onSave).toHaveBeenCalledWith(
				expect.objectContaining({ turnSettings: { model: 'auto', effort: 'think', route } })
			);
		});
	});

	it('prefills from the item own capture and returns it unchanged on save', () => {
		const { onSave } = renderWithSession('claude-code', {
			turnSettings: { model: 'sonnet', effort: 'think' },
		});
		fireEvent.keyDown(screen.getByPlaceholderText('Message to send…'), {
			key: 'Enter',
			metaKey: true,
		});
		expect(onSave).toHaveBeenCalledWith(
			expect.objectContaining({ turnSettings: { model: 'sonnet', effort: 'think' } })
		);
	});

	describe('Grok queued discovery', () => {
		beforeEach(() => vi.useFakeTimers());
		afterEach(() => {
			cleanup();
			vi.useRealTimers();
			vi.restoreAllMocks();
		});

		it.each([
			[{ model: 'captured-model', effort: 'captured-effort' }, 'captured-model', 'captured-effort'],
			[{}, undefined, undefined],
			[undefined, 'tab-model', 'tab-effort'],
		] as const)(
			'discovers from capture %j rather than later live overrides',
			async (turnSettings, model, effort) => {
				const { onSave } = renderWithSession(
					'grok',
					{ turnSettings },
					{
						customModel: 'agent-model',
						customEffort: 'agent-effort',
						aiTabs: [
							createMockAITab({
								id: 'tab-1',
								customModel: 'tab-model',
								customEffort: 'tab-effort',
							}),
						],
					}
				);
				await act(async () => {});
				expect(window.maestro.agents.getModels).toHaveBeenCalledWith({
					providerId: 'grok',
					context: expect.objectContaining({ model, effort }),
				});
				expect(window.maestro.agents.getConfigOptions).toHaveBeenCalledWith(
					expect.objectContaining({ context: expect.objectContaining({ model, effort }) }),
					'reasoningEffort'
				);
				fireEvent.click(screen.getByRole('button', { name: 'Save' }));
				expect(onSave).toHaveBeenCalledTimes(1);
				// The capture also stamps the provider, routing and Run on, so compare
				// only the model and effort the discovery was asked about.
				const saved = onSave.mock.calls[0][0];
				expect(saved.turnSettings?.model).toBe(model);
				expect(saved.turnSettings?.effort).toBe(effort);
			}
		);

		it('invalidates suggestions immediately and debounces changed account, path, cwd and SSH context', async () => {
			renderWithSession(
				'grok',
				{ turnSettings: { model: 'captured' } },
				{
					cwd: '/account-a/project',
					customPath: '/account-a/bin/grok',
					customEnvVars: { GROK_HOME: '/account-a' },
				}
			);
			await act(async () => {});
			expect(screen.getByRole('option', { name: 'queued-grok-model' })).toBeInTheDocument();
			(window.maestro.agents.getModels as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
				status: 'discovered',
				options: ['account-b-model'],
			});
			const changed = {
				cwd: '/account-b/project',
				customPath: '/account-b/bin/grok',
				customEnvVars: { GROK_HOME: '/account-b', GROK_AUTH: '' },
				sessionSshRemoteConfig: { enabled: true, remoteId: 'configured-remote' },
				sshRemoteId: 'observed-remote',
			};
			act(() =>
				useSessionStore.setState((state) => ({ sessions: [{ ...state.sessions[0], ...changed }] }))
			);
			expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(299);
			});
			expect(window.maestro.agents.getModels).toHaveBeenCalledTimes(1);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(window.maestro.agents.getModels).toHaveBeenLastCalledWith({
				providerId: 'grok',
				context: { kind: 'draft', ...changed, model: 'captured', effort: undefined },
			});
			expect(screen.getByRole('option', { name: 'account-b-model' })).toBeInTheDocument();
			expect(screen.queryByRole('option', { name: 'queued-grok-model' })).not.toBeInTheDocument();
		});

		it.each(['unavailable', 'configured-fallback'] as const)(
			'preserves manual values with %s discovery',
			async (status) => {
				const { onSave } = renderWithSession(
					'grok',
					{ turnSettings: { model: 'saved-model', effort: 'saved-effort' } },
					{},
					status
				);
				await act(async () => {});
				expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
				expect(
					screen.getAllByText(
						status === 'configured-fallback' ? /configured value retained/ : /Options unavailable\./
					)
				).toHaveLength(2);
				fireEvent.change(screen.getByLabelText('Model for this message'), {
					target: { value: 'manual-model' },
				});
				fireEvent.change(screen.getByLabelText('Effort for this message'), {
					target: { value: 'manual-effort' },
				});
				fireEvent.click(screen.getByRole('button', { name: 'Save' }));
				expect(onSave).toHaveBeenCalledWith(
					expect.objectContaining({
						turnSettings: { model: 'manual-model', effort: 'manual-effort' },
					})
				);
			}
		);

		it('keeps missing cwd unavailable without probing a host account', async () => {
			renderWithSession('grok', {}, { cwd: '' });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(300);
			});
			expect(window.maestro.agents.getModels).not.toHaveBeenCalled();
			expect(window.maestro.agents.getConfigOptions).not.toHaveBeenCalled();
			expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
			expect(screen.getByLabelText('Model for this message')).toBeEnabled();
		});
	});
});
