/**
 * @file openUiSurface.test.ts
 * @description `maestro-cli open feedback` must behave like the Feedback
 * button: open the modal fresh, or restore a parked draft instead of replacing
 * it (which would throw the running conversation away).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as runtimeContext from '../../../renderer/utils/runtimeContext';
import { resetStore } from '../../helpers/resetStores';
import { openUiSurface, openUiSurfaceAndConfirm } from '../../../renderer/utils/openUiSurface';
import { registerLayerIdReader } from '../../../renderer/services/layerPresence';
import {
	selectModalData,
	selectModalOpen,
	useModalStore,
} from '../../../renderer/stores/modalStore';
import { useFeedbackDraftStore } from '../../../renderer/stores/feedbackDraftStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';
import { useClaudeUsageStore } from '../../../renderer/stores/claudeUsageStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useThroughputGaugeStore } from '../../../renderer/stores/throughputGaugeStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useCrewStore } from '../../../renderer/stores/crewStore';
import { useUIStore } from '../../../renderer/stores/uiStore';

describe('openUiSurface - feedback', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('feedback');
		useFeedbackDraftStore.getState().reset();
	});

	it('opens the Send Feedback modal', () => {
		expect(openUiSurface({ surface: 'feedback' })).toEqual({ ok: true });
		expect(selectModalOpen('feedback')(useModalStore.getState())).toBe(true);
	});

	it('restores a minimized draft rather than opening a fresh modal', () => {
		useModalStore.getState().openModal('feedback');
		useFeedbackDraftStore.getState().setMinimized(true);

		expect(openUiSurface({ surface: 'feedback' })).toEqual({ ok: true });

		expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
		expect(selectModalOpen('feedback')(useModalStore.getState())).toBe(true);
	});
});

describe('openUiSurface - remote-control', () => {
	beforeEach(() => useModalStore.getState().closeModal('remoteControl'));
	afterEach(() => vi.restoreAllMocks());

	it('opens the modal in the desktop app, by its id and by its CLI alias', () => {
		for (const surface of ['remote-control', 'live']) {
			useModalStore.getState().closeModal('remoteControl');
			expect(openUiSurface({ surface })).toEqual({ ok: true });
			expect(selectModalOpen('remoteControl')(useModalStore.getState())).toBe(true);
		}
	});

	it('refuses in a browser, which would cut itself off', () => {
		vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(true);
		expect(openUiSurface({ surface: 'remote-control' })).toMatchObject({ ok: false });
		expect(selectModalOpen('remoteControl')(useModalStore.getState())).toBe(false);
	});
});

describe('openUiSurface - remote-desktop-access', () => {
	beforeEach(() => useModalStore.getState().closeModal('remoteDesktopAccess'));
	afterEach(() => vi.restoreAllMocks());

	it('opens the modal in the desktop app', () => {
		expect(openUiSurface({ surface: 'remote-desktop-access' })).toEqual({ ok: true });
		expect(selectModalOpen('remoteDesktopAccess')(useModalStore.getState())).toBe(true);
	});

	it('refuses in a browser, where nobody may approve a device', () => {
		vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(true);
		expect(openUiSurface({ surface: 'remote-desktop-access' })).toMatchObject({ ok: false });
		expect(selectModalOpen('remoteDesktopAccess')(useModalStore.getState())).toBe(false);
	});
});

describe('openUiSurface - quick-chat', () => {
	it('shows the Quick Chat window through the main process, not as a modal', () => {
		const show = vi.mocked(window.maestro.quickChat.window);
		show.mockClear();
		expect(openUiSurface({ surface: 'quick-chat' })).toEqual({ ok: true });
		expect(show).toHaveBeenCalledWith('show');
		expect(selectModalOpen('quickChat')(useModalStore.getState())).toBe(false);
	});

	it('opens it in the page in a browser, and leaves the desktop window alone', () => {
		vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(true);
		const show = vi.mocked(window.maestro.quickChat.window);
		show.mockClear();
		expect(openUiSurface({ surface: 'quick-chat' })).toEqual({ ok: true });
		expect(show).not.toHaveBeenCalled();
		expect(selectModalOpen('quickChat')(useModalStore.getState())).toBe(true);
	});
});

describe('openUiSurface - settings deep links', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('settings');
	});

	it.each(['system-one', 'library/speech'])('opens Settings on Models at %s', (subTab) => {
		expect(openUiSurface({ surface: 'settings', tab: 'models', subTab })).toEqual({
			ok: true,
		});
		expect(selectModalOpen('settings')(useModalStore.getState())).toBe(true);
		expect(selectModalData('settings')(useModalStore.getState())).toMatchObject({
			tab: 'models',
			subTab,
		});
	});

	it('still opens `local-models` as the Models tab', () => {
		expect(openUiSurface({ surface: 'settings', tab: 'local-models' })).toEqual({ ok: true });
		const data = selectModalData('settings')(useModalStore.getState());
		expect(data).toMatchObject({ tab: 'models' });
		expect(data?.subTab).toBeUndefined();
	});

	it('refuses an unknown inner tab and opens nothing', () => {
		const result = openUiSurface({ surface: 'settings', tab: 'models', subTab: 'nope' });
		expect(result.ok).toBe(false);
		expect(result.error).toContain('Valid sub-tabs: overview, library, library/engines');
		expect(selectModalOpen('settings')(useModalStore.getState())).toBe(false);
	});

	it('refuses an inner tab without a tab', () => {
		const result = openUiSurface({ surface: 'settings', subTab: 'library' });
		expect(result.ok).toBe(false);
		expect(result.error).toContain('--sub-tab needs --tab');
	});
});

describe('openUiSurface - delegation graph', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('delegationGraph');
	});

	it('opens the Delegation Graph by id and by alias, with no Encore Feature to refuse it', () => {
		expect(openUiSurface({ surface: 'delegation-graph' })).toEqual({ ok: true });
		expect(selectModalOpen('delegationGraph')(useModalStore.getState())).toBe(true);
		// No scope: the graph opens on every agent.
		expect(selectModalData('delegationGraph')(useModalStore.getState())).toBeUndefined();

		useModalStore.getState().closeModal('delegationGraph');
		expect(openUiSurface({ surface: 'delegation' })).toEqual({ ok: true });
		expect(selectModalOpen('delegationGraph')(useModalStore.getState())).toBe(true);
	});

	it('refuses a tab, since the graph has none', () => {
		const result = openUiSurface({ surface: 'delegation-graph', tab: 'peers' });

		expect(result.ok).toBe(false);
		expect(result.error).toContain('has no tabs');
		expect(selectModalOpen('delegationGraph')(useModalStore.getState())).toBe(false);
	});

	it('opens the Delegation Graph on one group (`open delegation-graph --group`)', () => {
		expect(openUiSurface({ surface: 'delegation-graph', group: 'group-1' })).toEqual({
			ok: true,
		});

		expect(selectModalOpen('delegationGraph')(useModalStore.getState())).toBe(true);
		expect(selectModalData('delegationGraph')(useModalStore.getState())).toEqual({
			scope: { kind: 'group', groupId: 'group-1' },
		});
	});

	it('opens the Delegation Graph on one agent (`open delegation-graph --agent`)', () => {
		expect(openUiSurface({ surface: 'delegation-graph', agent: 'agent-1' })).toEqual({ ok: true });

		expect(selectModalData('delegationGraph')(useModalStore.getState())).toEqual({
			scope: { kind: 'agent', sessionId: 'agent-1' },
		});
	});

	it('refuses a group on a surface that does not open on one, and opens nothing', () => {
		useModalStore.getState().closeModal('about');

		const result = openUiSurface({ surface: 'about', group: 'group-1' });

		expect(result.ok).toBe(false);
		expect(result.error).toContain('--group does not apply');
		expect(selectModalOpen('about')(useModalStore.getState())).toBe(false);
	});
});

describe('openUiSurface - logs', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('logViewer');
	});

	it("opens the System Log Viewer on Maestro's log with no tab", () => {
		expect(openUiSurface({ surface: 'logs' })).toEqual({ ok: true });
		expect(selectModalOpen('logViewer')(useModalStore.getState())).toBe(true);
		expect(selectModalData('logViewer')(useModalStore.getState())?.source).toBeUndefined();
	});

	it('opens on one source (`open logs --tab model-server`)', () => {
		expect(openUiSurface({ surface: 'logs', tab: 'model-server' })).toEqual({ ok: true });
		expect(selectModalData('logViewer')(useModalStore.getState())).toEqual({
			source: 'model-server',
		});
	});

	it('refuses a source that does not exist', () => {
		const result = openUiSurface({ surface: 'logs', tab: 'nope' });
		expect(result.ok).toBe(false);
		expect(selectModalOpen('logViewer')(useModalStore.getState())).toBe(false);
	});
});

describe('openUiSurface - group settings', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('groupSettings');
	});

	it('opens Group Settings on the group it was given', () => {
		expect(openUiSurface({ surface: 'group-settings', group: 'group-1' })).toEqual({ ok: true });
		expect(selectModalOpen('groupSettings')(useModalStore.getState())).toBe(true);
		expect(selectModalData('groupSettings')(useModalStore.getState())).toMatchObject({
			groupId: 'group-1',
		});
	});

	it('opens Group Settings on the tab asked for (`open group-settings --tab lifecycle`)', () => {
		expect(
			openUiSurface({ surface: 'group-settings', group: 'group-1', tab: 'lifecycle' })
		).toEqual({ ok: true });
		expect(selectModalData('groupSettings')(useModalStore.getState())).toEqual({
			groupId: 'group-1',
			tab: 'lifecycle',
		});
	});

	it('is refused without a group, and opens nothing', () => {
		const result = openUiSurface({ surface: 'group-settings' });
		expect(result.ok).toBe(false);
		expect(result.error).toContain('pass --group');
		expect(selectModalOpen('groupSettings')(useModalStore.getState())).toBe(false);
	});
});

describe('openUiSurface - add hosted agent', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('newInstance');
	});

	it('opens New Agent on the host source (`open add-hosted-agent`)', () => {
		expect(openUiSurface({ surface: 'add-hosted-agent' })).toEqual({ ok: true });
		expect(selectModalOpen('newInstance')(useModalStore.getState())).toBe(true);
		expect(selectModalData('newInstance')(useModalStore.getState())).toEqual({
			duplicatingSessionId: null,
			presetSource: 'host',
		});
	});
});

describe('openUiSurface - agent settings', () => {
	const session = createMockSession({ id: 'agent-1', name: 'Builder' });

	beforeEach(() => {
		useModalStore.getState().closeModal('editAgent');
		useSessionStore.setState({ sessions: [session] });
	});

	it('opens Edit Agent for the agent it was given, on the tab it was last on', () => {
		expect(openUiSurface({ surface: 'agent-settings', agent: 'agent-1' })).toEqual({ ok: true });
		expect(selectModalOpen('editAgent')(useModalStore.getState())).toBe(true);
		const data = selectModalData('editAgent')(useModalStore.getState());
		expect(data?.session.id).toBe('agent-1');
		expect(data?.initialTab).toBeUndefined();
	});

	it('opens Edit Agent on the tab asked for (`open agent-settings --tab peers`)', () => {
		expect(openUiSurface({ surface: 'edit-agent', agent: 'agent-1', tab: 'Peers' })).toEqual({
			ok: true,
		});
		expect(selectModalData('editAgent')(useModalStore.getState())).toMatchObject({
			session: { id: 'agent-1' },
			initialTab: 'peers',
		});
	});

	it('is refused without an agent, and opens nothing', () => {
		const result = openUiSurface({ surface: 'agent-settings' });
		expect(result.ok).toBe(false);
		expect(result.error).toContain('pass --agent');
		expect(selectModalOpen('editAgent')(useModalStore.getState())).toBe(false);
	});

	it('is refused for an agent that is gone, and opens nothing', () => {
		const result = openUiSurface({ surface: 'agent-settings', agent: 'agent-gone' });
		expect(result).toEqual({ ok: false, error: 'Agent not found: agent-gone' });
		expect(selectModalOpen('editAgent')(useModalStore.getState())).toBe(false);
	});

	it("refuses an agent on a surface that is not one agent's, and opens nothing", () => {
		useModalStore.getState().closeModal('about');

		const result = openUiSurface({ surface: 'about', agent: 'agent-1' });

		expect(result.ok).toBe(false);
		expect(result.error).toContain('--agent does not apply');
		expect(selectModalOpen('about')(useModalStore.getState())).toBe(false);
	});
});

describe('openUiSurface - continuity-preview', () => {
	const log = { id: 'l1', timestamp: 1, source: 'user' as const, text: 'hi' };
	const agent = (id: string, logs: (typeof log)[]) => {
		const session = createMockSession({ id, name: id });
		const aiTabs = [{ ...session.aiTabs[0], id: `${id}-tab`, logs }];
		return { ...session, aiTabs: aiTabs as typeof session.aiTabs, activeTabId: `${id}-tab` };
	};

	it("opens on the named agent's open tab, else the active agent's, and refuses an empty one", () => {
		useSessionStore.setState({
			sessions: [agent('a1', [log]), agent('a2', [log]), agent('a3', [])],
			activeSessionId: 'a1',
		});
		const opened = () => useModalStore.getState().modals.get('continuityPreview')?.data;

		expect(openUiSurface({ surface: 'continuity-preview' }).ok).toBe(true);
		expect(opened()).toEqual({ sessionId: 'a1', tabId: 'a1-tab' });
		expect(openUiSurface({ surface: 'continuity', agent: 'a2' }).ok).toBe(true);
		expect(opened()).toEqual({ sessionId: 'a2', tabId: 'a2-tab' });
		expect(openUiSurface({ surface: 'continuity', agent: 'a3' }).error).toContain('no messages');
	});
});

describe('openUiSurface - throughput-gauge', () => {
	const initialEncore = useSettingsStore.getState().encoreFeatures;
	const setGaugeFlag = (on: boolean) =>
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, throughputGauge: on },
		}));

	beforeEach(() => {
		useThroughputGaugeStore.setState({ placement: 'hidden' });
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: initialEncore });
	});

	it('shows the floating gauge through its own store, not as a modal', () => {
		setGaugeFlag(true);
		expect(openUiSurface({ surface: 'throughput-gauge' })).toEqual({ ok: true });
		expect(useThroughputGaugeStore.getState().placement).toBe('floating');
	});

	it('resolves the gauge by its aliases', () => {
		setGaugeFlag(true);
		expect(openUiSurface({ surface: 'tps' })).toEqual({ ok: true });
		expect(useThroughputGaugeStore.getState().placement).toBe('floating');
	});

	it('refuses while the Encore Feature is off, reporting to the caller only', () => {
		setGaugeFlag(false);
		const toastsBefore = useNotificationStore.getState().toasts.length;
		const result = openUiSurface({ surface: 'throughput-gauge' });
		expect(result.ok).toBe(false);
		expect(result.error).toContain('Settings → Plugins');
		expect(useThroughputGaugeStore.getState().placement).toBe('hidden');
		// No in-app toast advertising the disabled feature.
		expect(useNotificationStore.getState().toasts.length).toBe(toastsBefore);
	});
});

describe('openUiSurface - Encore-gated tabs', () => {
	const initialEncore = useSettingsStore.getState().encoreFeatures;

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: initialEncore });
		useModalStore.getState().closeModal('usageDashboard');
	});

	it("refuses the Usage Dashboard's Cue tab while Cue is off", () => {
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, usageStats: true, maestroCue: false },
		}));
		const result = openUiSurface({ surface: 'usage-dashboard', tab: 'cue' });
		expect(result.ok).toBe(false);
		expect(result.error).toContain('Cue');
		expect(selectModalOpen('usageDashboard')(useModalStore.getState())).toBe(false);
	});
});

describe('openUiSurface - updates', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('updateCheck');
	});

	it.each(['updates', 'rollback'])('opens Check for Updates or Rollback as %s', (name) => {
		expect(openUiSurface({ surface: name })).toEqual({ ok: true });
		expect(selectModalOpen('updateCheck')(useModalStore.getState())).toBe(true);
	});
});

describe('openUiSurface - discovery', () => {
	it.each(['did-you-know', 'discovery'])(
		'opens a random unseen tip through %s even with launch tips disabled',
		(surface) => {
			const previous = useSettingsStore.getState();
			useSettingsStore.setState({
				didYouKnowEnabled: false,
				didYouKnowSeenTipIds: ['maestro-cue'],
			});
			try {
				expect(openUiSurface({ surface })).toEqual({ ok: true });
				expect(selectModalOpen('didYouKnow')(useModalStore.getState())).toBe(true);
				const data = useModalStore.getState().getData('didYouKnow') as { startTipId: string };
				expect(data.startTipId).toBeTruthy();
				expect(data.startTipId).not.toBe('maestro-cue');
			} finally {
				useModalStore.getState().closeModal('didYouKnow');
				useSettingsStore.setState(previous);
			}
		}
	);
});

describe('openUiSurface - crew dossier deep links', () => {
	const initialEncore = useSettingsStore.getState().encoreFeatures;

	beforeEach(() => {
		useSettingsStore.setState({ encoreFeatures: { ...initialEncore, crew: true } });
		useModalStore.getState().closeModal('crewHq');
		resetStore(useCrewStore);
	});

	afterEach(() => {
		resetStore(useCrewStore);
		vi.restoreAllMocks();
		useSettingsStore.setState({ encoreFeatures: initialEncore });
		useModalStore.getState().closeModal('crewHq');
	});

	it('clears a previously open floating dossier before selecting a new roster persona', () => {
		useCrewStore.setState({ dossierModalPersonaId: 'alice', selectedPersonaId: 'alice' });

		expect(openUiSurface({ surface: 'crew', params: { persona: 'bob' } })).toEqual({ ok: true });
		expect(useCrewStore.getState().activeTab).toBe('roster');
		expect(useCrewStore.getState().selectedPersonaId).toBe('bob');
		expect(useCrewStore.getState().dossierModalPersonaId).toBeNull();
		expect(selectModalOpen('crewHq')(useModalStore.getState())).toBe(true);
	});

	it('I34: opens the floating dossier over a non-roster tab with a single loadDossier fetch', () => {
		const loadDossierSpy = vi.fn().mockResolvedValue(undefined);
		useCrewStore.setState({ loadDossier: loadDossierSpy });

		expect(
			openUiSurface({ surface: 'crew', tab: 'stage', params: { persona: 'rainmaker' } })
		).toEqual({ ok: true });
		expect(useCrewStore.getState().activeTab).toBe('stage');
		expect(useCrewStore.getState().selectedPersonaId).toBe('rainmaker');
		expect(useCrewStore.getState().dossierModalPersonaId).toBe('rainmaker');
		expect(selectModalOpen('crewHq')(useModalStore.getState())).toBe(true);
		expect(loadDossierSpy).toHaveBeenCalledTimes(1);
		expect(loadDossierSpy).toHaveBeenCalledWith('rainmaker');
	});

	it('I33: clears hosted-peer mode when explicit persona is passed, and preserves it otherwise', () => {
		useCrewStore.setState({ selectedPeerId: 'peer-studio' });

		// Without persona: preserves hosted-peer selection and supports the 'models' tab
		expect(openUiSurface({ surface: 'crew', tab: 'models' })).toEqual({ ok: true });
		expect(useCrewStore.getState().activeTab).toBe('models');
		expect(useCrewStore.getState().selectedPeerId).toBe('peer-studio');

		// With explicit persona: clears hosted-peer mode before loading local persona dossier
		const loadDossierSpy = vi.fn().mockResolvedValue(undefined);
		useCrewStore.setState({ loadDossier: loadDossierSpy });
		expect(
			openUiSurface({ surface: 'crew', tab: 'roster', params: { persona: 'hipster' } })
		).toEqual({ ok: true });
		expect(useCrewStore.getState().selectedPeerId).toBeNull();
		expect(useCrewStore.getState().selectedPersonaId).toBe('hipster');
		expect(loadDossierSpy).toHaveBeenCalledTimes(1);
		expect(loadDossierSpy).toHaveBeenCalledWith('hipster');
	});
});

describe('openUiSurface - usage dashboard tabs', () => {
	const setCue = (maestroCue: boolean) =>
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, usageStats: true, maestroCue },
		}));
	let refresh: ReturnType<typeof useClaudeUsageStore.getState>['refresh'];

	beforeEach(() => {
		refresh = useClaudeUsageStore.getState().refresh;
		useModalStore.getState().closeModal('usageDashboard');
		useUIStore.setState({ usageDashboardViewMode: 'overview' });
		useClaudeUsageStore.setState({ snapshots: {}, loaded: false });
		setCue(false);
	});

	afterEach(() => useClaudeUsageStore.setState({ refresh, snapshots: {}, loaded: false }));

	it('refuses a tab the dashboard does not offer instead of showing Overview', () => {
		const result = openUiSurface({ surface: 'usage-dashboard', tab: 'cue' });
		expect(result.ok).toBe(false);
		expect(result.error).toContain('The Cue tab of Usage Dashboard is turned off');
		expect(openUiSurface({ surface: 'usage-dashboard', tab: 'provider-usage' }).ok).toBe(false);
		expect(selectModalOpen('usageDashboard')(useModalStore.getState())).toBe(false);
	});

	it('opens a tab the dashboard offers', () => {
		setCue(true);
		expect(openUiSurface({ surface: 'usage-dashboard', tab: 'cue' })).toEqual({ ok: true });
		expect(useUIStore.getState().usageDashboardViewMode).toBe('cue');
	});

	it('loads the saved plan readings before it decides the Providers tab is missing', async () => {
		const load = vi.fn(async () => {});
		useClaudeUsageStore.setState({ refresh: load });
		const result = await openUiSurfaceAndConfirm({
			surface: 'usage-dashboard',
			tab: 'provider-usage',
		});
		expect(load).toHaveBeenCalledOnce();
		expect(result.error).toContain('no plan usage');
	});
});

describe('openUiSurfaceAndConfirm', () => {
	let layers: string[];

	beforeEach(() => {
		vi.useFakeTimers();
		layers = [];
		registerLayerIdReader(() => layers);
		useModalStore.getState().closeModal('about');
	});

	afterEach(() => {
		registerLayerIdReader(null);
		vi.useRealTimers();
	});

	it('answers ok only once the surface has mounted a layer', async () => {
		let settled = false;
		const pending = openUiSurfaceAndConfirm({ surface: 'about' }).finally(() => (settled = true));

		await vi.advanceTimersByTimeAsync(200);
		expect(settled).toBe(false);

		layers = ['layer-about'];
		await vi.advanceTimersByTimeAsync(100);
		await expect(pending).resolves.toEqual({ ok: true });
	});

	it('fails and withdraws the request when nothing mounts', async () => {
		layers = ['some-other-layer'];
		const pending = openUiSurfaceAndConfirm({ surface: 'about' });
		await vi.advanceTimersByTimeAsync(5000);

		const result = await pending;
		expect(result.ok).toBe(false);
		expect(result.error).toContain('did not appear on screen');
		expect(selectModalOpen('about')(useModalStore.getState())).toBe(false);
	});

	it('leaves a surface it did not open alone when nothing mounts', async () => {
		useModalStore.getState().openModal('about');
		const pending = openUiSurfaceAndConfirm({ surface: 'about' });
		await vi.advanceTimersByTimeAsync(5000);

		expect((await pending).ok).toBe(false);
		expect(selectModalOpen('about')(useModalStore.getState())).toBe(true);
	});

	it('answers ok at once for a surface that is already up', async () => {
		useModalStore.getState().openModal('about');
		layers = ['layer-about'];
		await expect(openUiSurfaceAndConfirm({ surface: 'about' })).resolves.toEqual({ ok: true });
	});

	it('passes a refusal through', async () => {
		const result = await openUiSurfaceAndConfirm({ surface: 'no-such-surface' });
		expect(result).toEqual({ ok: false, error: 'Unknown surface "no-such-surface"' });
	});
});
