/**
 * useCuePolicyNotifications - Non-intrusive toast/Notification Center alerts
 * when Cue needs an answer from the user while CueModal is closed.
 *
 * Mounts once in App.tsx (alongside `useCueBundleAgentSync`):
 * - Never steals focus or opens a modal over the user's active terminal/chat.
 * - Coalesces duplicate alerts per `(policyId, subscriptionName)` within a day,
 *   so a job that waits for one approval alerts once, not on every event.
 * - Emits a durable `ToastClickAction` (`open-surface` -> `cue` -> `dashboard`) that persists in Notification Center and survives reloads.
 */

import { useEffect, useRef } from 'react';
import type { CuePendingEscalationSummary } from '../../../shared/cue/policy-contracts';
import { cuePolicyPinsAccessOnly } from '../../../shared/cue/policy-registry';
import { DURATION_MS } from '../../../shared/duration';
import { useModalStore } from '../../stores/modalStore';
import { notifyToast } from '../../stores/notificationStore';
import { useSettingsStore } from '../../stores/settingsStore';

const COALESCE_WINDOW_MS = DURATION_MS.day;

function isCueModalOpen(): boolean {
	return useModalStore.getState().modals.get('cueModal')?.open === true;
}

export function useCuePolicyNotifications(): void {
	const cueEnabled = useSettingsStore((s) => s.encoreFeatures.maestroCue);
	const recentAlertsRef = useRef<Map<string, number>>(new Map());

	useEffect(() => {
		if (!cueEnabled) return;
		const policyApi = typeof window !== 'undefined' ? window.maestro?.cuePolicy : undefined;
		const cueApi = typeof window !== 'undefined' ? window.maestro?.cue : undefined;
		if (!policyApi?.onEscalationOpened && !cueApi?.onActivityUpdate) return;

		const emitEscalationToast = (escalation: CuePendingEscalationSummary) => {
			if (escalation.status !== 'pending') return;
			// When CueModal is open, the Dashboard lists it in place.
			if (isCueModalOpen()) return;

			const dedupeKey = `${escalation.policyId}::${escalation.subscriptionName}`;
			const now = Date.now();
			const last = recentAlertsRef.current.get(dedupeKey);
			if (last !== undefined && now - last < COALESCE_WINDOW_MS) {
				return;
			}
			recentAlertsRef.current.set(dedupeKey, now);

			// Prune stale coalesce keys to keep memory bounded
			if (recentAlertsRef.current.size > 64) {
				for (const [k, ts] of recentAlertsRef.current) {
					if (now - ts >= COALESCE_WINDOW_MS) {
						recentAlertsRef.current.delete(k);
					}
				}
			}

			notifyToast({
				color: 'yellow',
				title: cuePolicyPinsAccessOnly(escalation.policyId)
					? `"${escalation.subscriptionName}" needs full access`
					: `Cue holds a delivery for "${escalation.subscriptionName}"`,
				message: escalation.violation.message,
				clickAction: {
					kind: 'open-surface',
					surface: 'cue',
					tab: 'dashboard',
				},
			});
		};

		const unsubOpened = policyApi?.onEscalationOpened?.(emitEscalationToast);
		const unsubActivity = cueApi?.onActivityUpdate?.((payload) => {
			if (payload?.type === 'policyEscalation') {
				emitEscalationToast(payload.escalation);
			}
		});

		return () => {
			unsubOpened?.();
			unsubActivity?.();
		};
	}, [cueEnabled]);
}
