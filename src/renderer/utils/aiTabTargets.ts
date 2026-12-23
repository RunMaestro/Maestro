/**
 * The AI tabs of an agent a "To" dropdown offers (Design Mode's pick card, the
 * File Preview's Review tray), so both list the same tabs in the same order
 * under the same names.
 */

import type { FilterableSelectOption } from '../components/ui/FilterableSelect';
import type { Session } from '../types';
import { getTabDisplayName } from './tabHelpers';
import { visibleAiTabs } from './unifiedTabOrderUtils';

/** One AI tab a message can be sent to. */
export interface AiTabTarget {
	id: string;
	/** The name its chip shows in the tab strip. */
	name: string;
	/** Mid-turn: a queued message waits for the turn to end. */
	busy: boolean;
}

/** The agent's AI tabs in tab-strip order, hidden consult tabs left out. */
export function listAiTabTargets(session: Session): AiTabTarget[] {
	const order = new Map<string, number>();
	session.unifiedTabOrder?.forEach((ref, index) => {
		if (ref.type === 'ai') order.set(ref.id, index);
	});
	return [...visibleAiTabs(session.aiTabs)]
		.sort(
			(a, b) =>
				(order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER)
		)
		.map((tab) => ({ id: tab.id, name: getTabDisplayName(tab), busy: tab.state === 'busy' }));
}

/** Those tabs as dropdown rows, with the active and the busy ones marked. */
export function aiTabTargetOptions(
	targets: readonly AiTabTarget[],
	activeTabId: string | null | undefined
): FilterableSelectOption[] {
	return targets.map((tab) => {
		const hint = [tab.id === activeTabId ? 'active' : '', tab.busy ? 'busy' : '']
			.filter(Boolean)
			.join(', ');
		return { value: tab.id, label: tab.name, ...(hint ? { hint } : {}) };
	});
}
