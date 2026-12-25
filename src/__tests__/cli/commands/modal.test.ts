/** `maestro-cli modal`: what it sends, what it refuses, and its exit codes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));

import { modalOpen, modalResult, modalUpdate } from '../../../cli/commands/modal';
import { withMaestroClient } from '../../../cli/services/maestro-client';

let sent: Array<Record<string, unknown>>;
let replies: Array<Record<string, unknown>>;
const record = (over: Record<string, unknown> = {}) => ({
	success: true,
	modal: { id: 'm', title: 'T', mode: 'blocks', status: 'open', actions: [], ...over },
});
const BODY = JSON.stringify([{ kind: 'field', name: 'a', type: 'text' }]);

describe('maestro-cli modal', () => {
	const spies = useCliProcessSpies({}, () => {
		sent = [];
		replies = [record()];
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({
				sendCommand: vi.fn().mockImplementation(async (message: Record<string, unknown>) => {
					sent.push(message);
					return replies.length > 1 ? replies.shift() : replies[0];
				}),
			} as never)
		);
	});
	beforeEach(() => {
		for (const name of ['AGENT_ID', 'TAB_ID', 'RUN_PROOF_FILE']) {
			vi.stubEnv(`MAESTRO_CALLER_${name}`, '');
		}
	});

	afterEach(() => vi.unstubAllEnvs());

	it('opens as the calling agent, for its tab', async () => {
		vi.stubEnv('MAESTRO_CALLER_AGENT_ID', 'agent-1');
		vi.stubEnv('MAESTRO_CALLER_TAB_ID', 'tab-1');
		await modalOpen('m', {
			title: 'T',
			body: BODY,
			action: ['go:Ship it: now', 'no:Skip:neutral'],
		});
		expect(sent[0]).toMatchObject({
			type: 'agent_modal_command',
			action: 'open',
			id: 'm',
			agentId: 'agent-1',
			tabId: 'tab-1',
			background: false,
			actions: [
				{ id: 'go', label: 'Ship it: now' },
				{ id: 'no', label: 'Skip', tone: 'neutral' },
			],
		});
	});

	it.each([
		['content that is not JSON', { body: '[' }],
		['an unknown block', { body: '[{"kind":"nope"}]' }],
		['two kinds of content', { body: BODY, markdown: 'x' }],
		['no content', {}],
		['a timeout with nothing to wait for', { body: BODY, timeout: '5' }],
	])('refuses %s before it sends anything', async (_name, options) => {
		await expect(modalOpen('m', { title: 'T', ...options })).rejects.toThrow('process.exit(2)');
		expect(sent).toEqual([]);
	});

	it('--wait asks again until the user answers, then prints the values alone', async () => {
		replies = [
			record(),
			record(),
			record({ status: 'submitted', action: 'go', values: { a: 'x' } }),
		];
		await modalOpen('m', { title: 'T', body: BODY, wait: true, json: true });
		expect(sent.map((message) => message.action)).toEqual(['open', 'wait', 'wait']);
		expect(spies.getJsonOutput()).toMatchObject({
			status: 'submitted',
			action: 'go',
			values: { a: 'x' },
		});
	});

	it('exits 5 at the timeout and 1 when the user dismissed it', async () => {
		await expect(
			modalOpen('m', { title: 'T', body: BODY, wait: true, timeout: '0' })
		).rejects.toThrow('process.exit(5)');
		replies = [record({ status: 'dismissed' })];
		await expect(modalResult('m', {})).rejects.toThrow('process.exit(1)');
	});

	it('update sends only what changed', async () => {
		await modalUpdate('m', { data: '{"n":1}' });
		expect(sent[0]).toMatchObject({ action: 'update', id: 'm', data: { n: 1 } });
		expect(sent[0]).not.toHaveProperty('title');
		expect(sent[0]).not.toHaveProperty('blocks');
	});
});
