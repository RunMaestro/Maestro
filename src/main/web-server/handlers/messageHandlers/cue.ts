/**
 * Cue domain WebSocket message handlers.
 *
 * Handles: get_cue_status, get_cue_subscriptions, toggle_cue_subscription,
 * set_cue_subscription_gate, set_cue_subscription_injection_screen,
 * set_cue_subscription_on_battery, get_cue_battery, get_cue_activity, get_cue_fleet,
 * trigger_cue_subscription, cue_pipeline_*, cue_bundle_*, cue_policy_*, cue_susfactor_*, and Cue CLI parity messages.
 */

import { logger } from '../../../utils/logger';
import { invokeCallbackReply, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';
import {
	cueGateConditionProblem,
	parseCueGateOnUnavailable,
	type CueGateSetting,
} from '../../../../shared/cue/gate';
import {
	CUE_INJECTION_SCREEN_MODES,
	cueInjectionThresholdProblem,
	parseCueInjectionScreenMode,
	type CueInjectionScreenSetting,
} from '../../../../shared/cue/injection-screen';
import { CUE_ON_BATTERY, parseCueOnBattery } from '../../../../shared/cue/battery-hold';
import { parseCueTriggerOrigin } from '../../../../shared/cue/trigger-origin';

export function handleGetCueStatus(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getCueStatus',
		notConfigured: 'Cue status not available',
		replyType: 'cue_status',
		invoke: (cb) => cb(),
		formatReply: (status) => ({
			enabled: status.enabled,
			leaseBlockedReason: status.leaseBlockedReason,
			battery: status.battery,
			timestamp: Date.now(),
		}),
		errorPrefix: 'Failed to get Cue status',
		errorExtra: { requestId: message.requestId },
	});
}

export function handleGetCueSubscriptions(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string | undefined;
	if (!ctx.callbacks.getCueSubscriptions) {
		ctx.sendError(client, 'Cue subscriptions not available');
		return;
	}
	const statusPromise = ctx.callbacks.getCueStatus?.().catch(() => null) ?? Promise.resolve(null);
	Promise.all([ctx.callbacks.getCueSubscriptions(sessionId), statusPromise])
		.then(([subscriptions, status]) => {
			ctx.send(client, {
				type: 'cue_subscriptions',
				subscriptions,
				...(status?.leaseBlockedReason ? { leaseBlockedReason: status.leaseBlockedReason } : {}),
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to get Cue subscriptions: ${error.message}`);
		});
}

export function handleToggleCueSubscription(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const subscriptionId = message.subscriptionId as string;
	const enabled = message.enabled as boolean;
	const reply = { requestId: message.requestId };

	if (!subscriptionId) {
		ctx.sendError(client, 'Missing subscriptionId', reply);
		return;
	}
	if (typeof enabled !== 'boolean') {
		ctx.sendError(client, 'Missing or invalid enabled flag', reply);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'toggleCueSubscription',
		notConfigured: 'Cue toggle not available',
		replyType: 'toggle_cue_subscription_result',
		invoke: (cb) => cb(subscriptionId, enabled),
		formatReply: (success) => ({ success, subscriptionId, enabled, timestamp: Date.now() }),
		errorPrefix: 'Failed to toggle Cue subscription',
		errorExtra: reply,
	});
}

/**
 * Handle set_cue_subscription_gate message - set or remove a subscription's
 * gate. `gate: null` removes it; `gate: "<condition>"` sets it, with an
 * optional `gateOnUnavailable` (`run` | `skip`).
 *
 * The message is checked here, before the engine is asked: the bridge is the
 * boundary, and a frame that is neither a removal nor a usable condition is
 * refused by name instead of being read as one of them. `gate` absent is NOT
 * a removal: a caller that dropped the field must not erase a gate.
 */
export function handleSetCueSubscriptionGate(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const subscriptionId = message.subscriptionId;
	if (typeof subscriptionId !== 'string' || subscriptionId.length === 0) {
		ctx.sendError(client, 'Missing subscriptionId', { requestId: message.requestId });
		return;
	}

	let gate: CueGateSetting | null;
	if (message.gate === null) {
		gate = null;
	} else if (typeof message.gate === 'string') {
		const problem = cueGateConditionProblem(message.gate);
		if (problem) {
			ctx.sendError(client, problem, { requestId: message.requestId });
			return;
		}
		gate = { condition: message.gate };
		if (message.gateOnUnavailable !== undefined) {
			const onUnavailable = parseCueGateOnUnavailable(message.gateOnUnavailable);
			if (!onUnavailable) {
				ctx.sendError(client, 'Invalid gateOnUnavailable: must be "run" or "skip"', {
					requestId: message.requestId,
				});
				return;
			}
			gate.onUnavailable = onUnavailable;
		}
	} else {
		ctx.sendError(client, 'Missing gate: pass a condition, or null to remove the gate', {
			requestId: message.requestId,
		});
		return;
	}

	if (!ctx.callbacks.setCueSubscriptionGate) {
		ctx.sendError(client, 'Cue gate editing is not available', { requestId: message.requestId });
		return;
	}

	ctx.callbacks
		.setCueSubscriptionGate(subscriptionId, gate)
		.then((result) => {
			ctx.send(client, {
				type: 'set_cue_subscription_gate_result',
				success: result.ok,
				subscriptionId,
				...(result.ok ? { updated: result.updated } : { error: result.error }),
				gate: gate ? gate.condition.trim() : null,
				...(gate?.onUnavailable ? { gateOnUnavailable: gate.onUnavailable } : {}),
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to set the Cue gate: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle set_cue_subscription_injection_screen message - set a subscription's
 * prompt-injection screen: `mode` (`auto` | `on` | `off`) and an optional
 * `threshold` (above 0, at most 1).
 *
 * `mode` is required. A frame without it is refused instead of being read as
 * `auto`: that would turn off a screen someone set to `on`, on a caller's
 * dropped field.
 */
export function handleSetCueSubscriptionInjectionScreen(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const subscriptionId = message.subscriptionId;
	if (typeof subscriptionId !== 'string' || subscriptionId.length === 0) {
		ctx.sendError(client, 'Missing subscriptionId', { requestId: message.requestId });
		return;
	}

	const mode = parseCueInjectionScreenMode(message.mode);
	if (!mode) {
		ctx.sendError(client, `Invalid mode: must be one of ${CUE_INJECTION_SCREEN_MODES.join(', ')}`, {
			requestId: message.requestId,
		});
		return;
	}
	const setting: CueInjectionScreenSetting = { mode };
	if (message.threshold !== undefined) {
		const problem = cueInjectionThresholdProblem(message.threshold);
		if (problem) {
			ctx.sendError(client, problem, { requestId: message.requestId });
			return;
		}
		setting.threshold = message.threshold as number;
	}

	if (!ctx.callbacks.setCueSubscriptionInjectionScreen) {
		ctx.sendError(client, 'Cue injection screen editing is not available', {
			requestId: message.requestId,
		});
		return;
	}

	ctx.callbacks
		.setCueSubscriptionInjectionScreen(subscriptionId, setting)
		.then((result) => {
			ctx.send(client, {
				type: 'set_cue_subscription_injection_screen_result',
				success: result.ok,
				subscriptionId,
				...(result.ok ? { updated: result.updated } : { error: result.error }),
				mode: setting.mode,
				...(setting.threshold !== undefined ? { threshold: setting.threshold } : {}),
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to set the Cue injection screen: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle set_cue_subscription_on_battery message - set or remove whether a
 * subscription waits for power: `onBattery` is `run`, `hold`, or `null` to
 * follow the Save battery setting. A frame without the field is refused, not
 * read as a removal.
 */
export function handleSetCueSubscriptionOnBattery(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const reply = { requestId: message.requestId };
	const { subscriptionId } = message;
	if (typeof subscriptionId !== 'string' || subscriptionId.length === 0) {
		ctx.sendError(client, 'Missing subscriptionId', reply);
		return;
	}
	const onBattery = parseCueOnBattery(message.onBattery);
	if (!onBattery && message.onBattery !== null) {
		ctx.sendError(
			client,
			`Invalid onBattery: must be one of ${CUE_ON_BATTERY.join(', ')}, or null to follow the setting`,
			reply
		);
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'setCueSubscriptionOnBattery',
		notConfigured: 'Cue battery editing is not available',
		replyType: 'set_cue_subscription_on_battery_result',
		invoke: (cb) => cb(subscriptionId, onBattery),
		formatReply: (result) => ({
			success: result.ok,
			subscriptionId,
			...(result.ok ? { updated: result.updated } : { error: result.error }),
			onBattery,
			timestamp: Date.now(),
		}),
		errorPrefix: 'Failed to set the Cue battery choice',
		errorExtra: reply,
	});
}

/**
 * Handle get_cue_battery message - what every subscription does on battery, and
 * why (`maestro-cli cue battery`).
 */
export function handleGetCueBattery(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const reply = { requestId: message.requestId };
	if (!ctx.callbacks.getCueBattery) {
		ctx.sendError(client, 'Cue battery list not available', reply);
		return;
	}
	ctx.callbacks
		.getCueBattery()
		.then((list) => {
			if (!list) {
				ctx.sendError(client, 'Cue engine is not running in the app', reply);
				return;
			}
			ctx.send(client, { type: 'cue_battery', list, ...reply, timestamp: Date.now() });
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to get the Cue battery list: ${error.message}`, reply);
		});
}

/**
 * Handle get_cue_activity message - fetch Cue activity log
 */
export function handleGetCueActivity(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string | undefined;
	const limit = (message.limit as number) ?? 50;
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getCueActivity',
		notConfigured: 'Cue activity not available',
		replyType: 'cue_activity',
		invoke: (cb) => cb(sessionId, limit),
		formatReply: (entries) => ({ entries, timestamp: Date.now() }),
		errorPrefix: 'Failed to get Cue activity',
		errorExtra: { requestId: message.requestId },
	});
}

/**
 * Handle get_cue_fleet message - the Cue Dashboard's fleet summary, and the runs
 * of one hour when `hourStartMs` is set (`maestro-cli cue fleet`)
 */
export function handleGetCueFleet(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const hourStartMs = message.hourStartMs;
	if (
		hourStartMs !== undefined &&
		(typeof hourStartMs !== 'number' || !Number.isFinite(hourStartMs))
	) {
		ctx.sendError(client, 'Invalid hourStartMs: must be a number', {
			requestId: message.requestId,
		});
		return;
	}
	if (!ctx.callbacks.getCueFleet) {
		ctx.sendError(client, 'Cue fleet summary not available', { requestId: message.requestId });
		return;
	}
	ctx.callbacks
		.getCueFleet({ hourStartMs, includeHeartbeats: message.includeHeartbeats === true })
		.then((result) => {
			if (!result) {
				ctx.sendError(client, 'Cue engine is not running in the app', {
					requestId: message.requestId,
				});
				return;
			}
			ctx.send(client, {
				type: 'cue_fleet',
				...result,
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to get Cue fleet summary: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

export function handleTriggerCueSubscription(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const subscriptionName = message.subscriptionName;
	const prompt = message.prompt;
	if (typeof subscriptionName !== 'string' || subscriptionName.trim() === '') {
		ctx.sendError(client, 'Missing subscriptionName');
		return;
	}
	if (prompt !== undefined && typeof prompt !== 'string') {
		ctx.sendError(client, 'Invalid prompt: must be a string when provided');
		return;
	}
	const rawSourceAgentId = message.sourceAgentId;
	if (rawSourceAgentId !== undefined && typeof rawSourceAgentId !== 'string') {
		ctx.sendError(client, 'Invalid sourceAgentId: must be a string when provided');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'triggerCueSubscription',
		notConfigured: 'Cue trigger not available',
		replyType: 'trigger_cue_subscription_result',
		invoke: (cb) =>
			cb(
				subscriptionName,
				prompt as string | undefined,
				rawSourceAgentId as string | undefined,
				parseCueTriggerOrigin(message.startedByCue)
			),
		formatReply: (outcome) => ({ ...outcome, subscriptionName, timestamp: Date.now() }),
		errorPrefix: 'Failed to trigger Cue subscription',
		logErrorContext: 'WebSocket',
	});
}

export function handleCuePipelineList(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'listCuePipelines',
		notConfigured: 'Cue pipeline list not available',
		replyType: 'cue_pipeline_list_result',
		invoke: (cb) => cb(),
		formatReply: ({ pipelines }) => ({ pipelines, timestamp: Date.now() }),
		errorPrefix: 'Failed to list Cue pipelines',
		logErrorContext: 'WebSocket',
	});
}

export function handleCuePipelineGet(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const identifier = message.identifier;
	if (typeof identifier !== 'string' || identifier.length === 0) {
		ctx.sendError(client, 'Missing identifier (pipeline name or id)');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getCuePipeline',
		notConfigured: 'Cue pipeline get not available',
		replyType: 'cue_pipeline_get_result',
		invoke: (cb) => cb(identifier),
		formatReply: (pipeline) => ({ pipeline, timestamp: Date.now() }),
		errorPrefix: 'Failed to get Cue pipeline',
		logErrorContext: 'WebSocket',
	});
}

export function handleCuePipelineSet(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const identifier = message.identifier;
	const pipeline = message.pipeline;
	const policyRaw = message.policy;
	if (typeof identifier !== 'string' || identifier.length === 0) {
		ctx.sendError(client, 'Missing identifier (pipeline name or id)');
		return;
	}
	if (policyRaw !== 'add' && policyRaw !== 'replace') {
		ctx.sendError(client, 'Invalid policy: must be "add" or "replace"');
		return;
	}
	if (pipeline === undefined || pipeline === null) {
		ctx.sendError(client, 'Missing pipeline payload');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'setCuePipeline',
		notConfigured: 'Cue pipeline set not available',
		replyType: 'cue_pipeline_set_result',
		invoke: (cb) => cb(identifier, pipeline, policyRaw),
		formatReply: (result) => ({ result, timestamp: Date.now() }),
		errorPrefix: 'Failed to set Cue pipeline',
		logErrorContext: 'WebSocket',
	});
}

export function handleCuePipelineRemove(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const identifier = message.identifier;
	if (typeof identifier !== 'string' || identifier.length === 0) {
		ctx.sendError(client, 'Missing identifier (pipeline name or id)');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'removeCuePipeline',
		notConfigured: 'Cue pipeline remove not available',
		replyType: 'cue_pipeline_remove_result',
		invoke: (cb) => cb(identifier),
		formatReply: (result) => ({ result, timestamp: Date.now() }),
		errorPrefix: 'Failed to remove Cue pipeline',
		logErrorContext: 'WebSocket',
	});
}

function relayBundleOutcome(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage,
	callbackKey: 'exportCueBundle' | 'importCueBundle',
	type: 'cue_bundle_export' | 'cue_bundle_import'
): void {
	if (!message.request || typeof message.request !== 'object') {
		ctx.sendError(client, 'Missing bundle request');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey,
		notConfigured: 'Cue bundles are not available',
		replyType: `${type}_result`,
		invoke: (cb) => (cb as (req: unknown) => Promise<unknown>)(message.request),
		formatReply: (outcome) => ({ outcome, timestamp: Date.now() }),
		errorPrefix: 'Cue bundle operation failed',
		logErrorContext: 'WebSocket',
	});
}

export function handleCueBundleExport(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	relayBundleOutcome(ctx, client, message, 'exportCueBundle', 'cue_bundle_export');
}

export function handleCueBundleImport(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	relayBundleOutcome(ctx, client, message, 'importCueBundle', 'cue_bundle_import');
}

/**
 * WS message types restricted exclusively to authenticated local `maestro-cli`
 * sockets (`client.cli === true`). Remote web-desktop browsers are refused
 * fail-closed with `CUE_REMOTE_ACTOR_FORBIDDEN`.
 */
export const CUE_POLICY_CLI_ONLY_WS_TYPES: ReadonlySet<string> = new Set([
	'cue_policy_preset_set',
	'cue_policy_waive',
	'cue_policy_batch_waive',
	'cue_policy_revoke_all',
	'cue_policy_escalation_approve',
	'cue_susfactor_allow',
	'cue_susfactor_dismiss',
]);

function dispatchCueServiceAction(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage,
	callbackKey: 'cuePolicyAction' | 'cueParityAction',
	label: string,
	unavailableError: string
): void {
	const action = message.type;
	const resultType = `${action}_result`;
	const handler = ctx.callbacks[callbackKey];
	if (!handler) {
		ctx.send(client, {
			type: resultType,
			ok: false,
			error: unavailableError,
			requestId: message.requestId,
			timestamp: Date.now(),
		});
		return;
	}

	handler(action, message as Record<string, unknown>, {
		cli: client.cli === true,
		clientId: client.id,
	})
		.then((data) => {
			ctx.send(client, {
				type: resultType,
				ok: true,
				data,
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		})
		.catch((error: unknown) => {
			const err = error instanceof Error ? error : new Error(String(error));
			const code =
				typeof (error as { code?: unknown })?.code === 'string'
					? (error as { code: string }).code
					: undefined;
			const details =
				(error as { details?: unknown })?.details &&
				typeof (error as { details?: unknown }).details === 'object'
					? (error as { details: Record<string, unknown> }).details
					: undefined;
			logger.error(`${label} ${action} failed: ${err.message}`, 'WebSocket');
			ctx.send(client, {
				type: resultType,
				ok: false,
				...(code ? { code } : {}),
				...(details ? { details } : {}),
				error: err.message,
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		});
}

export function handleCuePolicyMessage(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const action = message.type;
	if (CUE_POLICY_CLI_ONLY_WS_TYPES.has(action) && client.cli !== true) {
		logger.warn(`Refused ${action} from non-CLI client ${client.id}`, 'WebSocket');
		ctx.send(client, {
			type: `${action}_result`,
			ok: false,
			code: 'CUE_REMOTE_ACTOR_FORBIDDEN',
			error: `Action "${action}" is restricted to Desktop and local maestro-cli.`,
			requestId: message.requestId,
			timestamp: Date.now(),
		});
		return;
	}
	dispatchCueServiceAction(
		ctx,
		client,
		message,
		'cuePolicyAction',
		'Cue policy action',
		'Cue policy service is not available'
	);
}

export function handleCueParityMessage(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	dispatchCueServiceAction(
		ctx,
		client,
		message,
		'cueParityAction',
		'Cue parity action',
		'Cue parity service is not available'
	);
}

const CUE_POLICY_TYPES = [
	'cue_policy_list',
	'cue_policy_preset_get',
	'cue_policy_preset_set',
	'cue_policy_evaluate_config',
	'cue_policy_waivers_list',
	'cue_policy_waive',
	'cue_policy_batch_waive',
	'cue_policy_revoke',
	'cue_policy_revoke_all',
	'cue_policy_audit',
	'cue_policy_escalations_list',
	'cue_policy_escalation_approve',
	'cue_policy_escalation_abort',
	'cue_susfactor_list',
	'cue_susfactor_allow',
	'cue_susfactor_dismiss',
] as const;

const CUE_PARITY_TYPES = [
	'cue_screen_status',
	'cue_settings_get',
	'cue_settings_set',
	'cue_engine_enable',
	'cue_engine_disable',
	'cue_run_list',
	'cue_run_show',
	'cue_run_stop',
	'cue_run_stop_all',
	'cue_backup_create',
	'cue_backup_list',
	'cue_backup_inspect',
	'cue_backup_diff',
	'cue_backup_restore',
	'cue_backup_delete',
	'cue_pipeline_rename',
	'cue_config_validate',
	'cue_config_show',
] as const;

export const CUE_HANDLERS: Record<string, MessageHandlerFn> = {
	get_cue_status: handleGetCueStatus,
	get_cue_subscriptions: handleGetCueSubscriptions,
	toggle_cue_subscription: handleToggleCueSubscription,
	set_cue_subscription_gate: handleSetCueSubscriptionGate,
	set_cue_subscription_injection_screen: handleSetCueSubscriptionInjectionScreen,
	set_cue_subscription_on_battery: handleSetCueSubscriptionOnBattery,
	get_cue_activity: handleGetCueActivity,
	get_cue_battery: handleGetCueBattery,
	get_cue_fleet: handleGetCueFleet,
	trigger_cue_subscription: handleTriggerCueSubscription,
	cue_pipeline_list: handleCuePipelineList,
	cue_pipeline_get: handleCuePipelineGet,
	cue_pipeline_set: handleCuePipelineSet,
	cue_pipeline_remove: handleCuePipelineRemove,
	cue_bundle_export: handleCueBundleExport,
	cue_bundle_import: handleCueBundleImport,
	...Object.fromEntries(CUE_POLICY_TYPES.map((type) => [type, handleCuePolicyMessage])),
	...Object.fromEntries(CUE_PARITY_TYPES.map((type) => [type, handleCueParityMessage])),
};
