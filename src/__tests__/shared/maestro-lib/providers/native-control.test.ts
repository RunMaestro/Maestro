import { describe, expect, it } from 'vitest';
import {
	buildNativeAcpBaseArgs,
	canStartProvider,
	cliTransportRefusal,
	controlModeForTurn,
	isHarnessControlMode,
	resolveHarnessControlMode,
	supportsAcpNativeControl,
} from '../../../../shared/maestro-lib/providers/native-control';
import { AGENT_DEFINITIONS } from '../../../../shared/maestro-lib/providers/definitions';
import { resolveHarnessControlSpawnMode } from '../../../../main/ipc/handlers/process/resolve-harness-control-mode';

describe('native control selection', () => {
	it('defaults to current and only opts supported ACP providers into native', () => {
		expect(resolveHarnessControlMode({ toolType: 'qwen3-coder' })).toBe('current');
		expect(
			resolveHarnessControlMode({ toolType: 'qwen3-coder', harnessControlMode: 'native' })
		).toBe('native');
		expect(resolveHarnessControlMode({ toolType: 'codex', harnessControlMode: 'native' })).toBe(
			'current'
		);
		expect(supportsAcpNativeControl('grok')).toBe(true);
		expect(supportsAcpNativeControl('factory-droid')).toBe(true);
		expect(isHarnessControlMode('native')).toBe(true);
		expect(isHarnessControlMode('app-server')).toBe(false);
	});

	it('keeps a Read-Only turn on the CLI where that launch holds the write fence', () => {
		for (const id of ['antigravity', 'opencode']) {
			expect(controlModeForTurn(id, 'native', true)).toBe('current');
			expect(controlModeForTurn(id, 'native', false)).toBe('native');
		}
		expect(controlModeForTurn('acp', 'native', true)).toBe('native');
		expect(controlModeForTurn('claude-code', 'native', true)).toBe('native');
	});

	it('can start a provider that was detected, or one whose command belongs to each agent', () => {
		expect(canStartProvider({ id: 'codex', available: true })).toBe(true);
		expect(canStartProvider({ id: 'codex', available: false })).toBe(false);
		expect(canStartProvider({ id: 'acp', available: false })).toBe(true);
	});

	it('builds provider-specific native launches without headless prompt flags', () => {
		for (const [id, expected] of [
			['grok', ['agent', 'stdio']],
			['qwen3-coder', ['--acp']],
			['factory-droid', ['exec', '--output-format', 'acp']],
			['antigravity', ['acp', '--stdio']],
			['opencode', ['acp']],
		] as const) {
			const agent = AGENT_DEFINITIONS.find((definition) => definition.id === id);
			expect(agent).toBeDefined();
			expect(buildNativeAcpBaseArgs(agent!, 'standard')).toEqual(expected);
		}
	});

	it('uses the persisted per-agent mode over stale inline data', () => {
		const sessionsStore = {
			get: () => [{ id: 'agent-a', harnessControlMode: 'native' }],
		};
		expect(
			resolveHarnessControlSpawnMode(
				{ toolType: 'qwen3-coder', harnessControlMode: 'current' },
				'agent-a',
				sessionsStore as never
			)
		).toBe('native');
		expect(
			resolveHarnessControlSpawnMode(
				{ toolType: 'qwen3-coder', harnessControlMode: 'native' },
				'missing',
				sessionsStore as never
			)
		).toBe('native');
	});

	it('treats persisted current as authoritative over stale inline native', () => {
		const sessionsStore = { get: () => [{ id: 'agent-a' }] };
		expect(
			resolveHarnessControlSpawnMode(
				{ toolType: 'qwen3-coder', harnessControlMode: 'native' },
				'agent-a',
				sessionsStore as never
			)
		).toBe('current');
	});

	it('resolves native for decorated Auto Run process IDs', () => {
		const sessionsStore = { get: () => [{ id: 'agent-a', harnessControlMode: 'native' }] };
		expect(
			resolveHarnessControlSpawnMode(
				{ toolType: 'qwen3-coder' },
				'agent-a',
				sessionsStore as never,
				'agent-a-batch-123'
			)
		).toBe('native');
	});

	it.each([undefined, 'current', 'native', 'nonsense'])(
		'runs the ACP agent natively whatever was saved (%s)',
		(harnessControlMode) => {
			expect(resolveHarnessControlMode({ toolType: 'acp', harnessControlMode })).toBe('native');
			const sessionsStore = { get: () => [{ id: 'agent-a', harnessControlMode }] };
			expect(
				resolveHarnessControlSpawnMode({ toolType: 'acp' }, 'agent-a', sessionsStore as never)
			).toBe('native');
		}
	);

	it('adds no launch argument to an ACP agent in any permission mode', () => {
		const acp = AGENT_DEFINITIONS.find((definition) => definition.id === 'acp')!;
		for (const mode of ['full', 'standard', 'readonly'] as const) {
			expect(buildNativeAcpBaseArgs(acp, mode)).toEqual([]);
		}
	});

	it('refuses a CLI transport only for the provider that has none', () => {
		expect(cliTransportRefusal('acp')).toContain('ACP Agent runs only over its native protocol');
		for (const { id } of AGENT_DEFINITIONS.filter((definition) => definition.id !== 'acp')) {
			expect(cliTransportRefusal(id)).toBeUndefined();
		}
	});
});
