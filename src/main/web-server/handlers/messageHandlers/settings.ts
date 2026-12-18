/**
 * Settings domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: get_settings, set_setting.
 */

import { screenWebSettingWrite } from '../../../../shared/webLogin';
import { getSettingsStore } from '../../../stores/getters';
import type { SettingValue } from '../../types';
import { invokeCallbackReply, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';
import { isRemoteSettingWritable } from '../bridgeDenyList';

/**
 * Allowlist of setting keys modifiable from the web interface.
 */
const ALLOWED_SETTING_KEYS: Record<string, true> = {
	activeThemeId: true,
	themeFollowSystem: true,
	lightThemeId: true,
	darkThemeId: true,
	customThemeColors: true,
	customThemeBaseId: true,
	themeGloss: true,
	fontSize: true,
	enterToSendAI: true,
	defaultSaveToHistory: true,
	defaultShowThinking: true,
	notificationsEnabled: true,
	audioFeedbackEnabled: true,
	colorBlindMode: true,
	conductorProfile: true,
	maxOutputLines: true,
};

/**
 * Handle get_settings message - return current settings
 */
export function handleGetSettings(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	if (!ctx.callbacks.getSettings) {
		ctx.sendError(client, 'Settings not configured');
		return;
	}

	const settings = ctx.callbacks.getSettings();
	ctx.send(client, {
		type: 'settings',
		settings,
		requestId: message.requestId,
	});
}

/**
 * Handle set_setting message - modify a single setting
 */
export function handleSetSetting(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const key = message.key as string;
	let value = message.value as SettingValue;

	if (!key || typeof key !== 'string') {
		ctx.sendError(client, 'Missing or invalid setting key');
		return;
	}

	// Only the CLI-secret-authenticated connection may control Encore features.
	const cliEncoreControl = client.cli === true && key === 'encoreFeatures';
	if (
		!cliEncoreControl &&
		(!Object.prototype.hasOwnProperty.call(ALLOWED_SETTING_KEYS, key) ||
			!isRemoteSettingWritable(key))
	) {
		ctx.sendError(client, `Setting key '${key}' is not modifiable from the web interface`);
		return;
	}

	if (value === undefined) {
		ctx.sendError(client, 'Missing setting value');
		return;
	}

	// `maestro-cli encore` writes Encore flags through this message and counts as
	// the desktop. A browser may not switch desktop-only flags (Web Login).
	if (!client.cli) {
		const screened = screenWebSettingWrite(key, value, () =>
			getSettingsStore().get('encoreFeatures')
		);
		if (!screened.ok) {
			ctx.sendError(client, screened.error);
			return;
		}
		value = screened.value as SettingValue;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'setSetting',
		notConfigured: 'Setting modification not configured',
		replyType: 'set_setting_result',
		invoke: (cb) => cb(key, value),
		formatReply: (success) => ({ success, key }),
		errorPrefix: 'Failed to set setting',
	});
}

export const SETTINGS_HANDLERS: Record<string, MessageHandlerFn> = {
	get_settings: handleGetSettings,
	set_setting: handleSetSetting,
};
