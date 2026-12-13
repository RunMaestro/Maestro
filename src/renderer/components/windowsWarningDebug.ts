import { logger } from '../utils/logger';

/**
 * Debug function to show the Windows warning modal from the console.
 * Usage: window.__showWindowsWarningModal()
 *
 * Kept in a tiny leaf module so `useAppInitialization` can register the debug
 * hook without statically pulling the lazy `WindowsWarningModal` chunk into
 * the startup bundle.
 */
export function exposeWindowsWarningModalDebug(
	setShowWindowsWarning: (show: boolean) => void
): void {
	(window as unknown as { __showWindowsWarningModal?: () => void }).__showWindowsWarningModal =
		() => {
			setShowWindowsWarning(true);
			logger.info('[WindowsWarningModal] Modal triggered via console command');
		};
}
