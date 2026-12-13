/**
 * @file openUiSurface.test.ts
 * @description `maestro-cli open feedback` must behave like the Feedback
 * button: open the modal fresh, or restore a parked draft instead of replacing
 * it (which would throw the running conversation away).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openUiSurface } from '../../../renderer/utils/openUiSurface';
import { selectModalOpen, useModalStore } from '../../../renderer/stores/modalStore';
import { useFeedbackDraftStore } from '../../../renderer/stores/feedbackDraftStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useThroughputGaugeStore } from '../../../renderer/stores/throughputGaugeStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useCrewStore } from '../../../renderer/stores/crewStore';

describe('openUiSurface - feedback', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('feedback');
		useFeedbackDraftStore.getState().reset();
	});

	it('opens the Send Feedback modal', () => {
		expect(openUiSurface('feedback')).toEqual({ ok: true });
		expect(selectModalOpen('feedback')(useModalStore.getState())).toBe(true);
	});

	it('restores a minimized draft rather than opening a fresh modal', () => {
		useModalStore.getState().openModal('feedback');
		useFeedbackDraftStore.getState().setMinimized(true);

		expect(openUiSurface('feedback')).toEqual({ ok: true });

		expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
		expect(selectModalOpen('feedback')(useModalStore.getState())).toBe(true);
	});
});

describe('openUiSurface - quick-chat', () => {
	it('shows the Quick Chat window through the main process, not as a modal', () => {
		const show = vi.mocked(window.maestro.quickChat.window);
		show.mockClear();
		expect(openUiSurface('quick-chat')).toEqual({ ok: true });
		expect(show).toHaveBeenCalledWith('show');
	});
});

describe('openUiSurface - throughput-gauge', () => {
	const initialEncore = useSettingsStore.getState().encoreFeatures;
	const setGaugeFlag = (on: boolean) =>
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, throughputGauge: on },
		}));

	beforeEach(() => {
		useThroughputGaugeStore.setState({ visible: false });
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: initialEncore });
	});

	it('shows the floating gauge through its own store, not as a modal', () => {
		setGaugeFlag(true);
		expect(openUiSurface('throughput-gauge')).toEqual({ ok: true });
		expect(useThroughputGaugeStore.getState().visible).toBe(true);
	});

	it('resolves the gauge by its aliases', () => {
		setGaugeFlag(true);
		expect(openUiSurface('tps')).toEqual({ ok: true });
		expect(useThroughputGaugeStore.getState().visible).toBe(true);
	});

	it('refuses while the Encore Feature is off, reporting to the caller only', () => {
		setGaugeFlag(false);
		const toastsBefore = useNotificationStore.getState().toasts.length;
		const result = openUiSurface('throughput-gauge');
		expect(result.ok).toBe(false);
		expect(result.error).toContain('Settings → Plugins');
		expect(useThroughputGaugeStore.getState().visible).toBe(false);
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
		const result = openUiSurface('usage-dashboard', 'cue');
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
		expect(openUiSurface(name)).toEqual({ ok: true });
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
				expect(openUiSurface(surface)).toEqual({ ok: true });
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
	const originalLoadDossier = useCrewStore.getState().loadDossier;

	beforeEach(() => {
		useSettingsStore.setState({ encoreFeatures: { ...initialEncore, crew: true } });
		useModalStore.getState().closeModal('crewHq');
		useCrewStore.setState({
			activeTab: 'stage',
			selectedPersonaId: null,
			dossierModalPersonaId: null,
			selectedPeerId: null,
			federationSnapshot: null,
			federationLoading: false,
			loadDossier: originalLoadDossier,
		});
	});

	afterEach(() => {
		useCrewStore.setState({ loadDossier: originalLoadDossier });
		vi.restoreAllMocks();
		useSettingsStore.setState({ encoreFeatures: initialEncore });
		useModalStore.getState().closeModal('crewHq');
	});

	it('clears a previously open floating dossier before selecting a new roster persona', () => {
		useCrewStore.setState({ dossierModalPersonaId: 'alice', selectedPersonaId: 'alice' });

		expect(openUiSurface('crew', undefined, { persona: 'bob' })).toEqual({ ok: true });
		expect(useCrewStore.getState().activeTab).toBe('roster');
		expect(useCrewStore.getState().selectedPersonaId).toBe('bob');
		expect(useCrewStore.getState().dossierModalPersonaId).toBeNull();
		expect(selectModalOpen('crewHq')(useModalStore.getState())).toBe(true);
	});

	it('I34: opens the floating dossier over a non-roster tab with a single loadDossier fetch', () => {
		const loadDossierSpy = vi.fn().mockResolvedValue(undefined);
		useCrewStore.setState({ loadDossier: loadDossierSpy });

		expect(openUiSurface('crew', 'stage', { persona: 'rainmaker' })).toEqual({ ok: true });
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
		expect(openUiSurface('crew', 'models')).toEqual({ ok: true });
		expect(useCrewStore.getState().activeTab).toBe('models');
		expect(useCrewStore.getState().selectedPeerId).toBe('peer-studio');

		// With explicit persona: clears hosted-peer mode before loading local persona dossier
		const loadDossierSpy = vi.fn().mockResolvedValue(undefined);
		useCrewStore.setState({ loadDossier: loadDossierSpy });
		expect(openUiSurface('crew', 'roster', { persona: 'hipster' })).toEqual({ ok: true });
		expect(useCrewStore.getState().selectedPeerId).toBeNull();
		expect(useCrewStore.getState().selectedPersonaId).toBe('hipster');
		expect(loadDossierSpy).toHaveBeenCalledTimes(1);
		expect(loadDossierSpy).toHaveBeenCalledWith('hipster');
	});
});
