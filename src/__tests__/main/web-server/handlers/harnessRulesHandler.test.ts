// Covers the harness_rules_* WebSocket messages that back
// `maestro-cli harness-rules`. Status is read-only; check and set_enabled act
// for the person at this machine, so only the CLI-secret connection may send
// them. Every message answers with its request id.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebSocket } from 'ws';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
}));

vi.mock('../../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
	captureMessage: vi.fn(),
}));

const getHarnessRulesService = vi.fn();
vi.mock('../../../../main/harness-rules/harness-rules-service', () => ({
	getHarnessRulesService: () => getHarnessRulesService(),
}));

import { WebSocketMessageHandler } from '../../../../main/web-server/handlers/messageHandlers';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';

function makeClient(cli: boolean): WebClient {
	return {
		socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebClient['socket'],
		id: cli ? 'cli-1' : 'browser-1',
		connectedAt: 0,
		...(cli ? { cli: true } : {}),
	};
}

function lastResponse(client: WebClient): Record<string, unknown> {
	const calls = (client.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0] as string);
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const STATUS = { setting: true, effective: { active: true }, pack: null, ruleIds: ['add-dir'] };
const OUTCOME = { ran: true, result: { at: 1, forced: true, outcome: 'unchanged', serial: 3 } };

describe('harness rules handlers', () => {
	let handler: WebSocketMessageHandler;
	let service: { getStatus: ReturnType<typeof vi.fn>; check: ReturnType<typeof vi.fn> };
	let setSetting: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		getHarnessRulesService.mockReset();
		service = {
			getStatus: vi.fn().mockResolvedValue(STATUS),
			check: vi.fn().mockResolvedValue(OUTCOME),
		};
		getHarnessRulesService.mockReturnValue(service);
		setSetting = vi.fn().mockResolvedValue(true);
		handler = new WebSocketMessageHandler();
		handler.setCallbacks({ setSetting } as never);
	});

	describe('harness_rules_status', () => {
		it('relays the status to any client', async () => {
			const browser = makeClient(false);
			handler.handleMessage(browser, { type: 'harness_rules_status', requestId: 'r1' });
			await flush();
			expect(lastResponse(browser)).toMatchObject({
				type: 'harness_rules_status_result',
				success: true,
				status: STATUS,
				requestId: 'r1',
			});
		});

		it('fails with the request id when the service is not running', async () => {
			getHarnessRulesService.mockReturnValue(null);
			const cli = makeClient(true);
			handler.handleMessage(cli, { type: 'harness_rules_status', requestId: 'r2' });
			await flush();
			expect(lastResponse(cli)).toMatchObject({
				type: 'harness_rules_status_result',
				success: false,
				error: 'Harness rules are not available in this session',
				requestId: 'r2',
			});
		});
	});

	describe('harness_rules_check', () => {
		it('refuses a non-CLI client without checking', async () => {
			const browser = makeClient(false);
			handler.handleMessage(browser, { type: 'harness_rules_check', requestId: 'r3' });
			await flush();
			expect(service.check).not.toHaveBeenCalled();
			expect(lastResponse(browser)).toMatchObject({
				type: 'harness_rules_check_result',
				success: false,
				error: 'Only maestro-cli may change harness rules',
				requestId: 'r3',
			});
		});

		it('runs an unthrottled cli check for the CLI and relays outcome and status', async () => {
			const cli = makeClient(true);
			handler.handleMessage(cli, { type: 'harness_rules_check', requestId: 'r4' });
			await flush();
			expect(service.check).toHaveBeenCalledWith('cli');
			expect(lastResponse(cli)).toMatchObject({
				type: 'harness_rules_check_result',
				success: true,
				outcome: OUTCOME,
				status: STATUS,
				requestId: 'r4',
			});
		});

		it('fails with the request id when the service is not running', async () => {
			getHarnessRulesService.mockReturnValue(null);
			const cli = makeClient(true);
			handler.handleMessage(cli, { type: 'harness_rules_check', requestId: 'r5' });
			await flush();
			expect(lastResponse(cli)).toMatchObject({
				success: false,
				error: 'Harness rules are not available in this session',
				requestId: 'r5',
			});
		});
	});

	describe('harness_rules_set_enabled', () => {
		it('refuses a non-CLI client without writing the setting', async () => {
			const browser = makeClient(false);
			handler.handleMessage(browser, {
				type: 'harness_rules_set_enabled',
				enabled: false,
				requestId: 'r6',
			});
			await flush();
			expect(setSetting).not.toHaveBeenCalled();
			expect(lastResponse(browser)).toMatchObject({
				type: 'harness_rules_set_enabled_result',
				success: false,
				error: 'Only maestro-cli may change harness rules',
				requestId: 'r6',
			});
		});

		it.each([true, false])('writes harnessRuleUpdates = %s for the CLI', async (enabled) => {
			const cli = makeClient(true);
			handler.handleMessage(cli, { type: 'harness_rules_set_enabled', enabled, requestId: 'r7' });
			await flush();
			expect(setSetting).toHaveBeenCalledWith('harnessRuleUpdates', enabled);
			expect(lastResponse(cli)).toMatchObject({
				type: 'harness_rules_set_enabled_result',
				success: true,
				status: STATUS,
				requestId: 'r7',
			});
		});

		it('refuses a value that is not a boolean', async () => {
			const cli = makeClient(true);
			handler.handleMessage(cli, {
				type: 'harness_rules_set_enabled',
				enabled: 'yes',
				requestId: 'r8',
			});
			await flush();
			expect(setSetting).not.toHaveBeenCalled();
			expect(lastResponse(cli)).toMatchObject({
				success: false,
				error: 'enabled must be true or false',
				requestId: 'r8',
			});
		});

		it('reports a setting the app did not save', async () => {
			setSetting.mockResolvedValue(false);
			const cli = makeClient(true);
			handler.handleMessage(cli, {
				type: 'harness_rules_set_enabled',
				enabled: true,
				requestId: 'r9',
			});
			await flush();
			expect(lastResponse(cli)).toMatchObject({
				success: false,
				error: 'The app did not save the setting',
				requestId: 'r9',
			});
		});
	});
});
