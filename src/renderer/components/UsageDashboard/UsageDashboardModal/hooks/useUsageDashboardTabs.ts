import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { UsageDashboardViewMode as ViewMode } from '../../../../types';
import { useUIStore } from '../../../../stores/uiStore';
import { buildUsageDashboardTabs, type UsageDashboardTabAvailability } from '../../availableTabs';

interface UseUsageDashboardTabsOptions extends UsageDashboardTabAvailability {
	contentRef: RefObject<HTMLDivElement | null>;
	onViewModeChanged: () => void;
}

export function useUsageDashboardTabs({
	cueTabEnabled,
	hasAnthropicUsageDetails,
	hasCodexUsageDetails,
	contentRef,
	onViewModeChanged,
}: UseUsageDashboardTabsOptions) {
	const setUsageDashboardViewMode = useUIStore((s) => s.setUsageDashboardViewMode);
	const [viewMode, setViewMode] = useState<ViewMode>(
		() => useUIStore.getState().usageDashboardViewMode
	);
	const viewModeRef = useRef(viewMode);
	viewModeRef.current = viewMode;

	const viewModeTabs = useMemo(
		() =>
			buildUsageDashboardTabs({ cueTabEnabled, hasAnthropicUsageDetails, hasCodexUsageDetails }),
		[cueTabEnabled, hasAnthropicUsageDetails, hasCodexUsageDetails]
	);

	const switchViewMode = useCallback(
		(mode: ViewMode) => {
			setViewMode(mode);
			setUsageDashboardViewMode(mode);
			onViewModeChanged();
			if (contentRef.current) {
				contentRef.current.scrollTop = 0;
			}
		},
		[contentRef, onViewModeChanged, setUsageDashboardViewMode]
	);

	// The store is also the deep link: `maestro-cli open usage-dashboard --tab`,
	// the command palette and other surfaces set it to pick a tab. The local
	// state was seeded from it only on mount, so a deep link into an
	// already-open dashboard changed the store and left the visible tab alone.
	const requestedViewMode = useUIStore((s) => s.usageDashboardViewMode);
	useEffect(() => {
		if (requestedViewMode !== viewModeRef.current) switchViewMode(requestedViewMode);
	}, [requestedViewMode, switchViewMode]);

	useEffect(() => {
		if (!viewModeTabs.some((tab) => tab.value === viewMode)) {
			switchViewMode('overview');
		}
	}, [viewModeTabs, viewMode, switchViewMode]);

	return {
		viewMode,
		viewModeRef,
		viewModeTabs,
		switchViewMode,
	};
}
