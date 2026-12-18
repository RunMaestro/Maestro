/**
 * Notifications settings slice for settingsStore (OS notifications, audio
 * feedback, idle notifications, and toast display, all consumed by
 * NotificationsPanel.tsx / Toast.tsx).
 */

import type { StateCreator } from 'zustand';
import type { ToastWidth } from '../../shared/toastWidth';
import { isToastWidth, TOAST_WIDTH_LABELS, describeToastWidth } from '../../shared/toastWidth';
import type { ToastPosition } from '../../shared/toastPosition';
import {
	DEFAULT_TOAST_POSITION,
	describeToastPosition,
	isToastPosition,
	TOAST_POSITION_LABELS,
	toastSidePanel,
} from '../../shared/toastPosition';
import {
	areToastsEnabled,
	DEFAULT_TOAST_DURATION,
	resolveEnabledToastDuration,
	TOAST_DURATION_OFF,
} from '../../shared/toastDuration';
import { notifyToast, useNotificationStore } from './notificationStore';
import type { SettingsStore } from './settingsStore';
import {
	asBoolean,
	createPersistedSettings,
	persistedSetting,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';
import {
	DEFAULT_SPOKEN_NOTICE_MODE,
	SPOKEN_NOTICES_SETTING_KEY,
	asSpokenNoticeMode,
	type SpokenNoticeMode,
} from '../../shared/spokenNotices';

/** How long a toast-setting preview stays up. Long enough to read, short enough not to linger. */
const TOAST_PREVIEW_DURATION_MS = 5000;

/**
 * ID of the live toast-setting preview (width or position), so a new pick
 * replaces it instead of stacking.
 */
let toastPreviewId: string | null = null;

/**
 * Fire a sample toast so a width or position change is visible the moment it
 * is picked, instead of waiting for the next real notification.
 */
function showToastSettingPreview(title: string, message: string): void {
	if (toastPreviewId) {
		useNotificationStore.getState().removeToast(toastPreviewId);
	}
	toastPreviewId = notifyToast({
		color: 'theme',
		title,
		message,
		duration: TOAST_PREVIEW_DURATION_MS,
		// In-app preview only: no TTS command, no Notification Center entry.
		skipCustomNotification: true,
		skipOsNotification: true,
		skipHistory: true,
	});
}

const simpleNotificationSettings = createPersistedSettings({
	osNotificationsEnabled: true,
	audioFeedbackEnabled: false,
	audioFeedbackCommand: 'say',
	notificationCenterEnabled: persistedSetting(false, { hydrate: asBoolean }),
	notificationCenterLarge: persistedSetting(false, { hydrate: asBoolean }),
	notificationCenterDetails: persistedSetting(false, { hydrate: asBoolean }),
	notificationCenterKeyboardNavigation: persistedSetting(false, { hydrate: asBoolean }),
	notificationHistoryQueuedReplies: persistedSetting(false, { hydrate: asBoolean }),
	notificationHistoryAutoRunTasks: persistedSetting(false, { hydrate: asBoolean }),
	idleNotificationEnabled: false,
	idleNotificationCommand: 'say Maestro is idle',
	/**
	 * When a finished turn is spoken about. `off` until the user opts in. Speaking aloud is
	 * consent: anything that is not one of the three modes reads as off.
	 */
	spokenNotices: persistedSetting<SpokenNoticeMode>(DEFAULT_SPOKEN_NOTICE_MODE, {
		key: SPOKEN_NOTICES_SETTING_KEY,
		hydrate: asSpokenNoticeMode,
	}),
});

export interface NotificationsState extends PersistedState<
	typeof simpleNotificationSettings.specs
> {
	toastWidth: ToastWidth;
	toastPosition: ToastPosition;
	toastDuration: number;
	/** Duration in effect before toasts were last switched off; restored when they come back on. */
	toastDurationBeforeOff: number;
}

export interface NotificationsActions extends PersistedActions<
	typeof simpleNotificationSettings.specs
> {
	setToastWidth: (value: ToastWidth) => void;
	setToastPosition: (value: ToastPosition) => void;
	setToastDuration: (value: number) => void;
	/** Switch in-app toasts off, or back on at the duration they had before. */
	setToastsEnabled: (enabled: boolean) => void;
}

export type NotificationsSlice = NotificationsState & NotificationsActions;

export const createNotificationsSlice: StateCreator<SettingsStore, [], [], NotificationsSlice> = (
	set,
	get
) => ({
	...simpleNotificationSettings.buildSlice(set),
	toastWidth: 'dynamic',
	toastPosition: DEFAULT_TOAST_POSITION,
	toastDuration: DEFAULT_TOAST_DURATION,
	toastDurationBeforeOff: DEFAULT_TOAST_DURATION,

	setToastWidth: (value) => {
		set({ toastWidth: value });
		window.maestro.settings.set('toastWidth', value);
		const sidePanel = toastSidePanel(get().toastPosition, get());
		showToastSettingPreview(
			`Toast Width: ${TOAST_WIDTH_LABELS[value]}`,
			describeToastWidth(value, sidePanel.width, sidePanel.name)
		);
	},

	setToastPosition: (value) => {
		set({ toastPosition: value });
		window.maestro.settings.set('toastPosition', value);
		showToastSettingPreview(
			`Toast Position: ${TOAST_POSITION_LABELS[value]}`,
			describeToastPosition(value)
		);
	},

	setToastDuration: (value) => {
		// Remember the duration being switched away from, whichever surface turns
		// toasts off (Settings "Off", the bell popover, the palette), so turning
		// them back on restores it instead of the factory default.
		const current = get().toastDuration;
		if (!areToastsEnabled(value) && areToastsEnabled(current)) {
			set({ toastDurationBeforeOff: current });
			window.maestro.settings.set('toastDurationBeforeOff', current);
		}
		set({ toastDuration: value });
		window.maestro.settings.set('toastDuration', value);
	},

	setToastsEnabled: (enabled) => {
		if (enabled === areToastsEnabled(get().toastDuration)) return;
		get().setToastDuration(
			enabled ? resolveEnabledToastDuration(get().toastDurationBeforeOff) : TOAST_DURATION_OFF
		);
	},
});

/** Mutates `patch` in place with any persisted Notifications fields found in `allSettings`. */
export function hydrateNotificationsSettings(
	allSettings: Record<string, unknown>,
	patch: Partial<NotificationsState>
): void {
	simpleNotificationSettings.hydrate(allSettings, patch);

	if (allSettings['toastWidth'] !== undefined) {
		patch.toastWidth = isToastWidth(allSettings['toastWidth'])
			? allSettings['toastWidth']
			: 'small';
	}

	if (allSettings['toastPosition'] !== undefined) {
		patch.toastPosition = isToastPosition(allSettings['toastPosition'])
			? allSettings['toastPosition']
			: DEFAULT_TOAST_POSITION;
	}

	if (allSettings['toastDuration'] !== undefined) {
		patch.toastDuration = allSettings['toastDuration'] as number;
	}

	if (typeof allSettings['toastDurationBeforeOff'] === 'number') {
		patch.toastDurationBeforeOff = resolveEnabledToastDuration(
			allSettings['toastDurationBeforeOff']
		);
	}
}
