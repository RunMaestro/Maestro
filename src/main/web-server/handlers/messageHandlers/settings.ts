/**
 * Settings domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: get_settings, set_setting.
 */

import { screenWebSettingWrite } from '../../../../shared/webLogin';
import { getSettingsStore } from '../../../stores/getters';
import type { SettingValue } from '../../types';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

/**
 * Allowlist of setting keys modifiable from the web interface.
 */
const ALLOWED_SETTING_KEYS = new Set([
	'activeThemeId',
	'themeFollowSystem',
	'lightThemeId',
	'darkThemeId',
	'customThemeColors',
	'customThemeBaseId',
	'themeGloss',
	'fontSize',
	'enterToSendAI',
	'defaultSaveToHistory',
	'defaultShowThinking',
	'notificationsEnabled',
	'audioFeedbackEnabled',
	'colorBlindMode',
	'conductorProfile',
	'maxOutputLines',
	'encoreFeatures',
]);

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

	if (!ALLOWED_SETTING_KEYS.has(key)) {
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

	if (!ctx.callbacks.setSetting) {
		ctx.sendError(client, 'Setting modification not configured');
		return;
	}

	ctx.callbacks
		.setSetting(key, value)
		.then((success) => {
			ctx.send(client, {
				type: 'set_setting_result',
				success,
				key,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to set setting: ${error.message}`);
		});
}
