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
	hasAntigravityUsageDetails,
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
			buildUsageDashboardTabs({
				cueTabEnabled,
				hasAnthropicUsageDetails,
				hasCodexUsageDetails,
				hasAntigravityUsageDetails,
			}),
		[cueTabEnabled, hasAnthropicUsageDetails, hasCodexUsageDetails, hasAntigravityUsageDetails]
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

	// A deep link (`maestro-cli open usage-dashboard --tab`, `openUiSurface`)
	// writes the store while the dashboard may already be open. Follow it, or the
	// open dashboard keeps its old tab while the caller is told it switched.
	const storeViewMode = useUIStore((s) => s.usageDashboardViewMode);
	useEffect(() => {
		if (storeViewMode !== viewModeRef.current) {
			switchViewMode(storeViewMode);
		}
	}, [storeViewMode, switchViewMode]);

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
