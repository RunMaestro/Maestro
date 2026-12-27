/** Which setting sends an agent's traffic past the Maestro proxy, and how it is told. */

import { describe, expect, it } from 'vitest';
import {
	claudeProxyOverride,
	codexProxyOverride,
	describeProxyConflict,
	envProxyOverride,
	groupProxyConflicts,
} from '../../../shared/local-models/proxy-conflicts';
import { resolveAgentGateway } from '../../../shared/local-models/gateway';

const PORT = 5555;
const layer = (file: string, url?: string) => ({
	file,
	settings: url === undefined ? {} : { env: { ANTHROPIC_BASE_URL: url } },
});

describe('claudeProxyOverride', () => {
	it('lets the strongest layer that sets the address decide', () => {
		const layers = [layer('user', 'http://127.0.0.1:8080'), layer('local', 'http://gw:1/x')];
		expect(claudeProxyOverride(layers, PORT)).toEqual({
			file: 'local',
			setting: 'env.ANTHROPIC_BASE_URL',
			url: 'http://gw:1/x',
		});
		expect(claudeProxyOverride([...layers, layer('managed')], PORT)?.file).toBe('local');
	});

	it('is no conflict when the deciding layer names the Maestro proxy', () => {
		const layers = [
			layer('user', 'http://gw:1'),
			layer('local', `http://localhost:${PORT}/anthropic`),
		];
		expect(claudeProxyOverride(layers, PORT)).toBeNull();
	});

	it.each([[null], ['text'], [{ env: [] }], [{ env: { ANTHROPIC_BASE_URL: '  ' } }]])(
		'finds nothing in %j',
		(settings) => {
			expect(claudeProxyOverride([{ file: 'user', settings }], PORT)).toBeNull();
		}
	);

	it('never carries a credential from the address', () => {
		const found = claudeProxyOverride(
			[layer('user', 'https://me:secret@gw.test/v1?key=abc')],
			PORT
		);
		expect(found?.url).toBe('https://gw.test/v1');
		expect(claudeProxyOverride([layer('user', 'secret-not-a-url')], PORT)?.url).toBeNull();
	});
});

describe('codexProxyOverride', () => {
	it('reports a provider with its own address', () => {
		const config = {
			model_provider: 'headroom',
			model_providers: { headroom: { base_url: 'http://127.0.0.1:8787/v1' } },
		};
		expect(codexProxyOverride('config.toml', config, PORT)).toEqual({
			file: 'config.toml',
			setting: 'model_provider = "headroom"',
			url: 'http://127.0.0.1:8787/v1',
		});
	});

	it('ignores openai_base_url, which loses to the address Maestro sets', () => {
		expect(codexProxyOverride('c', { openai_base_url: 'http://127.0.0.1:9' }, PORT)).toBeNull();
		expect(codexProxyOverride('c', { model_provider: 'openai' }, PORT)).toBeNull();
	});
});

describe('envProxyOverride', () => {
	const gateway = (value?: string) =>
		resolveAgentGateway({
			toolType: 'claude-code',
			gatewayUrl: `http://127.0.0.1:${PORT}/anthropic`,
			userEnvVars: value === undefined ? {} : { ANTHROPIC_BASE_URL: value },
		});

	it("reports the agent's own variable, which the launch leaves in place", () => {
		expect(envProxyOverride(gateway('http://10.0.0.2:4000'), PORT)).toEqual({
			file: null,
			setting: 'ANTHROPIC_BASE_URL',
			url: 'http://10.0.0.2:4000',
		});
		expect(envProxyOverride(gateway(), PORT)).toBeNull();
	});
});

describe('the words', () => {
	const override = { file: '/a/settings.json', setting: 'env.X', url: 'http://127.0.0.1:8080' };
	const agents = ['A', 'B', 'C', 'D', 'E'].map((name) => ({ id: name, name }));

	it('joins the agents that share one setting and counts past the third', () => {
		const [conflict, ...rest] = groupProxyConflicts(agents.map((agent) => ({ agent, override })));
		expect(rest).toEqual([]);
		expect(describeProxyConflict(conflict)).toMatch(/^A, B, C and 2 more: env\.X in \/a\/settings/);
	});

	it('names a tool only by its default loopback address', () => {
		const say = (url: string | null) => describeProxyConflict({ ...override, url, agents });
		expect(say('http://127.0.0.1:8080')).toContain("default address of RTK's proxy");
		expect(say('http://gw.test:8080')).not.toContain('RTK');
		expect(say(null)).toContain('to another address');
	});
});
