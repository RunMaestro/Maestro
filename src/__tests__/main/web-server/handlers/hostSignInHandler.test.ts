/**
 * The `host_sign_in_command` WebSocket handler behind `maestro-cli account hosts`,
 * `host-add` and `host-remove`. CLI sockets only.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const service = vi.hoisted(() => ({ runHostSignInCommand: vi.fn() }));
vi.mock('../../../../main/host-sign-in', () => service);

import { handleHostSignInCommand } from '../../../../main/web-server/handlers/messageHandlers/hostSignIn';

async function send(message: Record<string, unknown>, cli = true) {
	const ctx = { send: vi.fn() };
	await handleHostSignInCommand(
		ctx as never,
		{ id: 'c1', socket: {}, connectedAt: 0, ...(cli ? { cli: true } : {}) } as never,
		{ type: 'host_sign_in_command', requestId: 'r1', ...message }
	);
	return ctx.send.mock.calls.at(-1)?.[1] as Record<string, unknown>;
}

describe('handleHostSignInCommand', () => {
	beforeEach(() => vi.clearAllMocks());

	it('refuses a browser socket without dialing anything', async () => {
		expect(await send({ action: 'check' }, false)).toMatchObject({
			type: 'host_sign_in_command_result',
			success: false,
			requestId: 'r1',
		});
		expect(service.runHostSignInCommand).not.toHaveBeenCalled();
	});

	it('answers with the report', async () => {
		service.runHostSignInCommand.mockResolvedValue({ hosts: [], statuses: [] });
		expect(await send({ action: 'check' })).toMatchObject({ success: true, statuses: [] });
	});

	it('refuses a malformed target, and passes on why the service refused', async () => {
		expect(await send({ action: 'include', target: { account: '.ssh' } })).toMatchObject({
			success: false,
		});
		expect(service.runHostSignInCommand).not.toHaveBeenCalled();

		service.runHostSignInCommand.mockRejectedValue(new Error('no such host'));
		expect(await send({ action: 'status' })).toMatchObject({
			success: false,
			error: 'no such host',
		});
	});
});
