/**
 * Dev Server WebSocket message handlers (`maestro-cli dev-server`).
 *
 * Handles:
 * - dev_server_list
 * - dev_server_detect
 * - dev_server_start
 * - dev_server_expose
 * - dev_server_stop
 * - dev_server_logs
 *
 * Calls the exact same `devServerManager` singleton used by the desktop IPC
 * handlers so CLI and UI stay in sync.
 */

import { devServerManager } from '../../../dev-server';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

function resolveSessionContext(
	ctx: MessageHandlerContext,
	sessionId: string | undefined
): { sessionId?: string; sessionName?: string; cwd?: string } {
	if (!sessionId) return {};
	const session = ctx.callbacks.getSessions?.().find((s) => s.id === sessionId);
	if (!session) return { sessionId };
	return {
		sessionId: session.id,
		sessionName: session.name,
		cwd: session.cwd,
	};
}

export function handleDevServerList(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined;
	const servers = devServerManager.list(sessionId);
	ctx.send(client, {
		type: 'dev_server_list_result',
		success: true,
		servers,
		requestId: message.requestId,
	});
}

export function handleDevServerDetect(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionCtx = resolveSessionContext(
		ctx,
		typeof message.sessionId === 'string' ? message.sessionId : undefined
	);
	const cwd = (typeof message.cwd === 'string' && message.cwd.trim()) || sessionCtx.cwd || '';

	if (!cwd) {
		ctx.send(client, {
			type: 'dev_server_detect_result',
			success: false,
			error: 'Provide --cwd or target an agent with a working directory',
			requestId: message.requestId,
		});
		return;
	}

	const detected = devServerManager.detect(cwd);
	ctx.send(client, {
		type: 'dev_server_detect_result',
		success: true,
		cwd,
		detected,
		requestId: message.requestId,
	});
}

export async function handleDevServerStart(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const sessionCtx = resolveSessionContext(
		ctx,
		typeof message.sessionId === 'string' ? message.sessionId : undefined
	);
	const cwd = (typeof message.cwd === 'string' && message.cwd.trim()) || sessionCtx.cwd || '';

	if (!cwd) {
		ctx.send(client, {
			type: 'dev_server_start_result',
			success: false,
			error: 'Provide --cwd or target an agent with a working directory',
			requestId: message.requestId,
		});
		return;
	}

	const result = await devServerManager.start({
		sessionId: sessionCtx.sessionId,
		sessionName: sessionCtx.sessionName,
		cwd,
		command: typeof message.command === 'string' ? message.command : undefined,
		port: typeof message.port === 'number' ? message.port : undefined,
		label: typeof message.label === 'string' ? message.label : undefined,
		restart: message.restart === true,
		readyTimeoutMs: typeof message.readyTimeoutMs === 'number' ? message.readyTimeoutMs : undefined,
	});

	ctx.send(client, {
		type: 'dev_server_start_result',
		...result,
		requestId: message.requestId,
	});
}

export async function handleDevServerExpose(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const port = typeof message.port === 'number' ? message.port : Number(message.port);
	const sessionCtx = resolveSessionContext(
		ctx,
		typeof message.sessionId === 'string' ? message.sessionId : undefined
	);

	const result = await devServerManager.exposePort({
		port,
		sessionId: sessionCtx.sessionId,
		sessionName: sessionCtx.sessionName,
		cwd: (typeof message.cwd === 'string' && message.cwd.trim()) || sessionCtx.cwd,
		label: typeof message.label === 'string' ? message.label : undefined,
	});

	ctx.send(client, {
		type: 'dev_server_expose_result',
		...result,
		requestId: message.requestId,
	});
}

export async function handleDevServerStop(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	if (message.all === true) {
		await devServerManager.stopAll();
		ctx.send(client, {
			type: 'dev_server_stop_result',
			success: true,
			all: true,
			requestId: message.requestId,
		});
		return;
	}

	const target = typeof message.id === 'string' ? message.id : String(message.id ?? '');
	if (!target) {
		ctx.send(client, {
			type: 'dev_server_stop_result',
			success: false,
			error: 'Provide a dev server id or port, or pass --all',
			requestId: message.requestId,
		});
		return;
	}

	const result = await devServerManager.stop(target);
	ctx.send(client, {
		type: 'dev_server_stop_result',
		...result,
		id: target,
		requestId: message.requestId,
	});
}

export function handleDevServerLogs(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const target = typeof message.id === 'string' ? message.id : String(message.id ?? '');
	const tail = typeof message.tail === 'number' ? message.tail : 50;
	const logs = devServerManager.getLogs(target, tail);

	if (logs === null) {
		ctx.send(client, {
			type: 'dev_server_logs_result',
			success: false,
			error: `Dev server "${target}" not found`,
			requestId: message.requestId,
		});
		return;
	}

	ctx.send(client, {
		type: 'dev_server_logs_result',
		success: true,
		id: target,
		logs,
		requestId: message.requestId,
	});
}
