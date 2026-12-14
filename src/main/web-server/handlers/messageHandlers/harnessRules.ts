/**
 * Harness rules WebSocket message handlers, for `maestro-cli harness-rules`.
 *
 * `harness_rules_status` and `harness_rules_check` call the app's one
 * HarnessRulesService (src/main/harness-rules/harness-rules-service.ts), as the
 * Settings panel does over IPC. `harness_rules_set_enabled` writes the
 * `harnessRuleUpdates` setting through the renderer's settings store, the path
 * the Settings toggle takes, and the service follows the setting from there.
 */

import { getHarnessRulesService } from '../../../harness-rules/harness-rules-service';
import { HARNESS_RULE_UPDATES_SETTING } from '../../../../shared/harness-rules/status';
import type { MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

const NOT_RUNNING = 'Harness rules are not available in this session';
// Checking and toggling act for the person at this machine: only the
// CLI-secret connection may, never a web client.
const CLI_ONLY = 'Only maestro-cli may change harness rules';

/** Handle harness_rules_status - setting, effective state, pack, rules in force. */
export async function handleHarnessRulesStatus(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const service = getHarnessRulesService();
	ctx.send(client, {
		type: 'harness_rules_status_result',
		success: service !== null,
		...(service ? { status: await service.getStatus() } : { error: NOT_RUNNING }),
		requestId: message.requestId,
	});
}

/** Handle harness_rules_check - check for a newer pack now, then report. */
export async function handleHarnessRulesCheck(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const service = getHarnessRulesService();
	if (!service || client.cli !== true) {
		ctx.send(client, {
			type: 'harness_rules_check_result',
			success: false,
			error: service ? CLI_ONLY : NOT_RUNNING,
			requestId: message.requestId,
		});
		return;
	}
	const outcome = await service.check('cli');
	ctx.send(client, {
		type: 'harness_rules_check_result',
		success: true,
		outcome,
		status: await service.getStatus(),
		requestId: message.requestId,
	});
}

/** Handle harness_rules_set_enabled - turn the setting on or off. */
export async function handleHarnessRulesSetEnabled(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const reply = (fields: Record<string, unknown>) =>
		ctx.send(client, {
			type: 'harness_rules_set_enabled_result',
			requestId: message.requestId,
			...fields,
		});
	if (client.cli !== true) {
		reply({ success: false, error: CLI_ONLY });
		return;
	}
	if (typeof message.enabled !== 'boolean') {
		reply({ success: false, error: 'enabled must be true or false' });
		return;
	}
	if (!ctx.callbacks.setSetting) {
		reply({ success: false, error: 'Setting modification not configured' });
		return;
	}
	const written = await ctx.callbacks.setSetting(HARNESS_RULE_UPDATES_SETTING, message.enabled);
	if (!written) {
		reply({ success: false, error: 'The app did not save the setting' });
		return;
	}
	const service = getHarnessRulesService();
	reply({ success: true, ...(service ? { status: await service.getStatus() } : {}) });
}

export const HARNESS_RULES_HANDLERS: Record<string, MessageHandlerFn> = {
	harness_rules_status: handleHarnessRulesStatus,
	harness_rules_check: handleHarnessRulesCheck,
	harness_rules_set_enabled: handleHarnessRulesSetEnabled,
};
