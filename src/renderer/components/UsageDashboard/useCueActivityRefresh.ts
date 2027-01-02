import { useEffect } from 'react';
import { DASHBOARD_RESOURCE_DEBOUNCE_MS } from './useDashboardResource';

/**
 * Refetch a dashboard resource when Cue runs change. Cue runs live in their own
 * database, so no stats table update announces them.
 */
export function useCueActivityRefresh(refresh: () => unknown): void {
	useEffect(() => {
		const subscribe = window.maestro.cue?.onActivityUpdate;
		if (!subscribe) return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const unsubscribe = subscribe(() => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = null;
				void refresh();
			}, DASHBOARD_RESOURCE_DEBOUNCE_MS);
		});
		return () => {
			if (timer) clearTimeout(timer);
			unsubscribe();
		};
	}, [refresh]);
}
