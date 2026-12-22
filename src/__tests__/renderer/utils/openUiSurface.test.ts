/**
 * @file openUiSurface.test.ts
 * @description `maestro-cli open feedback` must behave like the Feedback
 * button: open the modal fresh, or restore a parked draft instead of replacing
 * it (which would throw the running conversation away).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openUiSurface, openUiSurfaceAndConfirm } from '../../../renderer/utils/openUiSurface';
import { registerLayerIdReader } from '../../../renderer/services/layerPresence';
import { selectModalOpen, useModalStore } from '../../../renderer/stores/modalStore';
import { useFeedbackDraftStore } from '../../../renderer/stores/feedbackDraftStore';
import { useClaudeUsageStore } from '../../../renderer/stores/claudeUsageStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../renderer/stores/uiStore';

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

describe('openUiSurface - updates', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('updateCheck');
	});

	it.each(['updates', 'rollback'])('opens Check for Updates or Rollback as %s', (name) => {
		expect(openUiSurface(name)).toEqual({ ok: true });
		expect(selectModalOpen('updateCheck')(useModalStore.getState())).toBe(true);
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
		const result = openUiSurface('usage-dashboard', 'cue');
		expect(result.ok).toBe(false);
		expect(result.error).toContain('Maestro Cue');
		expect(openUiSurface('usage-dashboard', 'anthropic-usage').ok).toBe(false);
		expect(selectModalOpen('usageDashboard')(useModalStore.getState())).toBe(false);
	});

	it('opens a tab the dashboard offers', () => {
		setCue(true);
		expect(openUiSurface('usage-dashboard', 'cue')).toEqual({ ok: true });
		expect(useUIStore.getState().usageDashboardViewMode).toBe('cue');
	});

	it('loads the saved plan readings before it decides a quota tab is missing', async () => {
		const load = vi.fn(async () => {});
		useClaudeUsageStore.setState({ refresh: load });
		const result = await openUiSurfaceAndConfirm('usage-dashboard', 'anthropic-usage');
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
		const pending = openUiSurfaceAndConfirm('about').finally(() => (settled = true));

		await vi.advanceTimersByTimeAsync(200);
		expect(settled).toBe(false);

		layers = ['layer-about'];
		await vi.advanceTimersByTimeAsync(100);
		await expect(pending).resolves.toEqual({ ok: true });
	});

	it('fails and withdraws the request when nothing mounts', async () => {
		layers = ['some-other-layer'];
		const pending = openUiSurfaceAndConfirm('about');
		await vi.advanceTimersByTimeAsync(5000);

		const result = await pending;
		expect(result.ok).toBe(false);
		expect(result.error).toContain('did not appear on screen');
		expect(selectModalOpen('about')(useModalStore.getState())).toBe(false);
	});

	it('leaves a surface it did not open alone when nothing mounts', async () => {
		useModalStore.getState().openModal('about');
		const pending = openUiSurfaceAndConfirm('about');
		await vi.advanceTimersByTimeAsync(5000);

		expect((await pending).ok).toBe(false);
		expect(selectModalOpen('about')(useModalStore.getState())).toBe(true);
	});

	it('answers ok at once for a surface that is already up', async () => {
		useModalStore.getState().openModal('about');
		layers = ['layer-about'];
		await expect(openUiSurfaceAndConfirm('about')).resolves.toEqual({ ok: true });
	});

	it('passes a refusal through', async () => {
		const result = await openUiSurfaceAndConfirm('no-such-surface');
		expect(result).toEqual({ ok: false, error: 'Unknown surface "no-such-surface"' });
	});
});
