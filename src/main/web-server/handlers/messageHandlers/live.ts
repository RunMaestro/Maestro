/**
 * Live mode WebSocket handler: `live_command`, the CLI half of the Left Bar
 * LIVE pill and its Remote Control row (`maestro-cli live status|on|off` and
 * `maestro-cli live tunnel on|off`).
 *
 * Routes to the ONE LiveModeController the pill's `live:set` IPC calls, so the
 * CLI reaches the same switch. Explicit `on` / `off` only, both idempotent.
 *
 * CLI ONLY: the socket must have presented this boot's CLI secret
 * (`client.cli`). The same server answers LAN and tunnel browsers, and none
 * of them may start or stop the host's server (the `live:*` switches are off
 * the bridge allowlist for the same reason).
 *
 * A switch replaces the server this socket is on, so the reply goes FIRST and
 * the switch starts once it is on the wire. The reply names the revision the
 * switch will finish at; the CLI reconnects through `cli-server.json` and
 * polls `status` until it gets there. Remote Control does not touch the
 * server, so `remote-on` / `remote-off` answer after the switch has finished.
 *
 * `disconnect-all` (`maestro-cli live disconnect-all`, the Remote Control modal's
 * "Disconnect Everyone") also replaces the server, so it answers first too.
 *
 * `tunnel-config-get` / `tunnel-config-set` read and save the user's own
 * Cloudflare tunnel (`maestro-cli live tunnel-config`), the same controller
 * call the Remote Control modal's "Your Domain" form makes. The read never
 * carries the token. A save moves a running tunnel onto the new setting and
 * answers once that restart has finished.
 *
 * `stable-link-get` / `stable-link-set` read and change the fixed link through
 * runmaestro.ai (`maestro-cli live stable-link`), the Remote Control modal's Stable Link
 * row. The answer never carries the write key.
 *
 * `https-get` / `https-set` read and change HTTPS (`maestro-cli live https`), the
 * Remote Control modal's HTTPS row. It is a second listener, so the CLI's socket stays up.
 */

import { logger } from '../../../utils/logger';
import { getLiveModeController } from '../../live-mode';
import {
	LIVE_COMMAND_RESULT,
	isLiveCommandAction,
	type LiveCommandResult,
} from '../../../../shared/liveMode';
import type { StableLinkAction } from '../../../../shared/stableLink';
import type { WebHttpsChange } from '../../../../shared/webHttps';
import { LOG_CONTEXT } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export function handleLiveCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const reply = (payload: LiveCommandResult, onSent?: () => void) => {
		ctx.send(
			client,
			{ type: LIVE_COMMAND_RESULT, ...payload, requestId: message.requestId },
			onSent
		);
	};

	if (!client.cli) {
		logger.warn(`[Web] Refused live_command from non-CLI client ${client.id}`, LOG_CONTEXT);
		reply({ success: false, error: 'Live mode cannot be switched over the web interface' });
		return;
	}

	const action = (message as Record<string, unknown>).action;
	if (!isLiveCommandAction(action)) {
		reply({ success: false, error: `Unknown live action: ${String(action)}` });
		return;
	}

	const controller = getLiveModeController();
	if (!controller) {
		reply({ success: false, error: 'Live mode is not available yet. Try again in a moment.' });
		return;
	}

	const status = controller.getStatus();
	if (action === 'status') {
		reply({ success: true, status });
		return;
	}

	if (action === 'tunnel-config-get') {
		reply({ success: true, namedTunnel: controller.getNamedTunnel(), status });
		return;
	}

	if (action === 'tunnel-config-set') {
		const raw = (message as Record<string, unknown>).namedTunnelConfig;
		const input =
			raw && typeof raw === 'object'
				? {
						hostname: String((raw as { hostname?: unknown }).hostname ?? ''),
						tunnel: String((raw as { tunnel?: unknown }).tunnel ?? ''),
					}
				: null;
		controller.setNamedTunnel(input).then(
			(result) =>
				reply({
					success: result.success,
					namedTunnel: result.namedTunnel,
					status: result.status,
					...(result.tunnel ? { tunnel: result.tunnel } : {}),
					...(result.error ? { error: result.error } : {}),
				}),
			(error: unknown) =>
				reply({ success: false, error: error instanceof Error ? error.message : String(error) })
		);
		return;
	}

	if (action === 'stable-link-get') {
		reply({ success: true, stableLink: controller.getStableLink(), status });
		return;
	}

	if (action === 'stable-link-set') {
		// The controller validates the action and answers an unknown one with an error.
		const change = (message as Record<string, unknown>).stableLinkAction as StableLinkAction;
		controller.setStableLink(change).then(
			(result) =>
				reply({
					success: result.success,
					stableLink: result.stableLink,
					status: controller.getStatus(),
					...(result.error ? { error: result.error } : {}),
				}),
			(error: unknown) =>
				reply({ success: false, error: error instanceof Error ? error.message : String(error) })
		);
		return;
	}

	if (action === 'https-get') {
		reply({ success: true, https: controller.getHttps(), status });
		return;
	}

	if (action === 'https-set') {
		const raw = (message as Record<string, unknown>).https;
		const { enabled, port } = (raw && typeof raw === 'object' ? raw : {}) as WebHttpsChange;
		controller
			.setHttps({
				...(typeof enabled === 'boolean' ? { enabled } : {}),
				...(port !== undefined ? { port } : {}),
			})
			.then(
				(result) => reply({ ...result, status: controller.getStatus() }),
				(error: unknown) =>
					reply({ success: false, error: error instanceof Error ? error.message : String(error) })
			);
		return;
	}

	if (action === 'remote-on' || action === 'remote-off') {
		const switching =
			action === 'remote-on' ? controller.startRemoteControl() : controller.stopRemoteControl();
		switching.then(
			(result) =>
				reply({
					success: result.success,
					changed: true,
					status: result.status,
					...(result.error ? { error: result.error } : {}),
				}),
			(error: unknown) =>
				reply({ success: false, error: error instanceof Error ? error.message : String(error) })
		);
		return;
	}

	const target = action === 'on';
	if (action !== 'disconnect-all' && status.live === target) {
		reply({ success: true, changed: false, status });
		return;
	}

	logger.info(`[Web] live_command: switching Live (${action})`, LOG_CONTEXT);
	reply({ success: true, changed: true, awaitRevision: status.revision + 1, status }, () => {
		setImmediate(() => {
			const switching: Promise<unknown> =
				action === 'disconnect-all' ? controller.disconnectAll() : controller.set(target);
			switching.catch((error: unknown) => {
				logger.error(
					`[Web] live_command ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
					LOG_CONTEXT
				);
			});
		});
	});
}
