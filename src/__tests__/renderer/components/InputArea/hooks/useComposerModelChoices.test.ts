import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useComposerModelChoices } from '../../../../../renderer/components/InputArea/hooks/useComposerModelChoices';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { projectTabProvider } from '../../../../../renderer/utils/providerTabSessions';
import type { RunOnTarget } from '../../../../../shared/local-models/run-on';
import { createInputAreaSession } from '../_fixtures';
import { pickTabModelSource } from '../../../../../renderer/services/tabModelSource';

vi.mock('../../../../../renderer/services/tabModelSource', () => ({
	pickTabModelSource: vi.fn(),
}));

const OLLAMA = {
	id: 'ollama',
	name: 'Ollama',
	kind: 'ollama' as const,
	baseUrl: 'http://127.0.0.1:11434',
	enabled: true,
};

describe('useComposerModelChoices', () => {
	beforeEach(() => {
		// The shipped defaults: no harness tier overrides, the model router off.
		useSettingsStore.setState({
			harnessTierDefaults: {},
			localModelAssignments: {},
			localModelEndpoints: [OLLAMA],
		});
	});

	describe('the Auto model choice', () => {
		it('offers Auto after (default) for a Claude Code agent, with its tooltip', () => {
			const { result } = renderHook(() =>
				useComposerModelChoices(createInputAreaSession(), ['', 'opus', 'sonnet'], 'opus')
			);

			expect(result.current.modelOptions).toEqual(['', 'auto', 'opus', 'sonnet']);
			expect(result.current.autoModelTitle).toContain(
				'Auto: picks the model and the effort for each turn.'
			);
			expect(result.current.autoModelTitle).toContain('The model router is off');
		});

		it('offers no Auto for an agent it would change nothing for', () => {
			// OpenCode has no effort ladder Maestro can name, and none of this
			// agent's tiers is mapped to a model.
			const { result } = renderHook(() =>
				useComposerModelChoices(createInputAreaSession({ toolType: 'opencode' }), ['opus'], 'opus')
			);

			expect(result.current.modelOptions).toEqual(['opus']);
			expect(result.current.autoModelTitle).toBeUndefined();
		});

		it('offers Auto for that agent once one of its tiers is mapped', () => {
			const agent = createInputAreaSession({
				toolType: 'opencode',
				tierTargets: { medium: { type: 'provider-model', model: 'opus' } },
			});
			const { result } = renderHook(() => useComposerModelChoices(agent, ['opus'], 'opus'));

			expect(result.current.modelOptions).toContain('auto');
		});

		it('names the router while one is assigned', () => {
			useSettingsStore.setState({
				localModelAssignments: { 'model-routing': { type: 'system-one' } },
			});
			const { result } = renderHook(() =>
				useComposerModelChoices(createInputAreaSession(), ['', 'opus'], 'auto')
			);

			expect(result.current.autoModelTitle).toContain('Decided by System One.');
		});
	});

	describe('the model source label', () => {
		it("shows the agent's model source in place of the model", () => {
			const agent = createInputAreaSession({
				runOn: { type: 'source', endpointId: 'ollama', model: 'deepseek-v4.1-flash:cloud' },
			});
			const { result } = renderHook(() => useComposerModelChoices(agent, ['opus[1m]'], 'opus[1m]'));

			expect(result.current.runOn).toBe('deepseek-v4.1-flash:cloud · Ollama');
		});

		it.each([
			[{ type: 'provider' }, undefined],
			[{ type: 'source', endpointId: 'ollama', model: 'tab-model' }, 'tab-model · Ollama'],
		] satisfies [RunOnTarget, string | undefined][])(
			'honors the tab Run on override %j',
			(runOn, expected) => {
				const session = createInputAreaSession({
					runOn: { type: 'source', endpointId: 'ollama', model: 'agent-model' },
				});
				session.aiTabs[0].runOn = runOn;
				const { agent } = projectTabProvider(session, session.aiTabs[0]);
				const { result } = renderHook(() =>
					useComposerModelChoices(agent, ['opus[1m]'], 'opus[1m]')
				);

				expect(result.current.runOn).toBe(expected);
			}
		);

		it('leaves the pill to Auto, which may choose another target', () => {
			const agent = createInputAreaSession({
				runOn: { type: 'source', endpointId: 'ollama', model: 'agent-model' },
			});
			const { result } = renderHook(() => useComposerModelChoices(agent, ['opus[1m]'], 'auto'));

			expect(result.current.runOn).toBeUndefined();
		});
	});

	describe('the model sources the menu lists', () => {
		const DEEPSEEK = {
			type: 'source',
			endpointId: 'ollama',
			model: 'deepseek-v4.1-flash:cloud',
		} as const;

		function choicesFor(session = createInputAreaSession(), tabRunOn?: RunOnTarget) {
			if (tabRunOn) session.aiTabs[0].runOn = tabRunOn;
			const { agent } = projectTabProvider(session, session.aiTabs[0]);
			return renderHook(() =>
				useComposerModelChoices(agent, ['opus'], 'opus', { session, tabId: 'tab-1' })
			).result.current;
		}

		it("binds the model source in force on the tab, the agent's when the tab has none", () => {
			const { modelSources } = choicesFor(createInputAreaSession({ runOn: DEEPSEEK }));

			expect(modelSources?.toolType).toBe('claude-code');
			expect(modelSources?.value).toEqual(DEEPSEEK);
		});

		it('reads an agent with no target as running on its provider', () => {
			expect(choicesFor().modelSources?.value).toEqual({ type: 'provider' });
		});

		it('shows the target in force on the tab, a saved tab target included', () => {
			const { modelSources } = choicesFor(createInputAreaSession({ runOn: DEEPSEEK }), {
				type: 'provider',
			});

			expect(modelSources?.value).toEqual({ type: 'provider' });
		});

		it("writes a pick to the composer's tab, not the agent", () => {
			choicesFor().modelSources?.onChange(DEEPSEEK);

			expect(pickTabModelSource).toHaveBeenCalledWith('session-1', 'tab-1', DEEPSEEK);
		});

		it('offers none without a tab to write to', () => {
			const session = createInputAreaSession();
			const { result } = renderHook(() =>
				useComposerModelChoices(session, ['opus'], 'opus', { session })
			);

			expect(result.current.modelSources).toBeUndefined();
		});

		it('offers none without the stored agent to write to', () => {
			const { result } = renderHook(() =>
				useComposerModelChoices(createInputAreaSession(), ['opus'], 'opus')
			);

			expect(result.current.modelSources).toBeUndefined();
		});

		it('offers none for a provider with no verified recipe', () => {
			expect(choicesFor(createInputAreaSession({ toolType: 'grok' })).modelSources).toBeUndefined();
		});

		it('offers none for an agent on an SSH remote', () => {
			const session = createInputAreaSession({
				sessionSshRemoteConfig: { enabled: true, remoteId: 'box' },
			} as never);

			expect(choicesFor(session).modelSources).toBeUndefined();
		});

		it('offers none for a hosted agent, whose turns run on its host', () => {
			const session = createInputAreaSession({
				liftedTo: { peer: 'box', agentId: 'host-agent', at: 1 },
			} as never);

			expect(choicesFor(session).modelSources).toBeUndefined();
		});

		it("offers none for a tab pinned to a provider other than the agent's", () => {
			const session = createInputAreaSession();
			session.aiTabs[0].tabProvider = 'codex';

			expect(choicesFor(session).modelSources).toBeUndefined();
		});
	});
});
