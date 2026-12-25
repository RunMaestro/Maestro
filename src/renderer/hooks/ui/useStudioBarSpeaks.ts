import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { isPhoneLayout, usePhoneLayout } from './useViewportBreakpoint';

const barIsOpen = (s: { leftSidebarOpen: boolean; leftSidebarHidden: boolean }) =>
	s.leftSidebarOpen && !s.leftSidebarHidden;

/**
 * Whether Studio's open Left Bar is naming who waits and who works. A popup or a
 * line elsewhere that says the same only speaks while this is false. A phone's
 * bar is a drawer that is usually shut, so it never counts.
 */
export function useStudioBarSpeaks(): boolean {
	const studio = useSettingsStore(selectStudioEnabled);
	const open = useUIStore(barIsOpen);
	return !usePhoneLayout() && studio && open;
}

/** {@link useStudioBarSpeaks} for code outside React. */
export function studioBarSpeaks(): boolean {
	return (
		selectStudioEnabled(useSettingsStore.getState()) &&
		barIsOpen(useUIStore.getState()) &&
		!isPhoneLayout()
	);
}
