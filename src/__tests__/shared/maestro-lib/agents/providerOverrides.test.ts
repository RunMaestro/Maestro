import { describe, it, expect } from 'vitest';
import {
	PROVIDER_OVERRIDE_KEYS,
	providerOverridesFor,
	swapProviderOverrides,
	type ProviderOverridesHolder,
} from '../../../../shared/maestro-lib/agents/providerOverrides';

function agent(overrides: Partial<ProviderOverridesHolder>): ProviderOverridesHolder {
	return { toolType: 'claude-code', ...overrides } as ProviderOverridesHolder;
}

/** Apply a swap the way the desktop does: spread the result over the agent. */
function applySwap(a: ProviderOverridesHolder, to: ProviderOverridesHolder['toolType']) {
	return { ...a, ...swapProviderOverrides(a, to), toolType: to } as ProviderOverridesHolder;
}

describe('providerOverrides', () => {
	it('lists every override key exactly once', () => {
		expect(new Set(PROVIDER_OVERRIDE_KEYS).size).toBe(PROVIDER_OVERRIDE_KEYS.length);
		expect(PROVIDER_OVERRIDE_KEYS).toContain('customModel');
		expect(PROVIDER_OVERRIDE_KEYS).toContain('harnessControlMode');
	});

	it('parks the outgoing provider overrides and restores them on the way back', () => {
		const claude = agent({ customModel: 'opus', customPath: '/bin/claude' });
		const codex = applySwap(claude, 'codex');

		expect(codex.toolType).toBe('codex');
		expect(codex.customModel).toBeUndefined();
		expect(codex.customPath).toBeUndefined();
		expect(codex.providerOverrides?.['claude-code']).toEqual({
			customModel: 'opus',
			customPath: '/bin/claude',
		});

		const back = applySwap(codex, 'claude-code');
		expect(back.customModel).toBe('opus');
		expect(back.customPath).toBe('/bin/claude');
		expect(back.providerOverrides).toBeUndefined();
	});

	it('keeps a per-provider entry for every provider the agent left', () => {
		const claude = agent({ customModel: 'opus' });
		const codex = applySwap(claude, 'codex');
		const withCodexModel = { ...codex, customModel: 'gpt-5' };
		const back = applySwap(withCodexModel, 'claude-code');

		expect(back.customModel).toBe('opus');
		expect(back.providerOverrides?.codex).toEqual({ customModel: 'gpt-5' });
	});

	it('clears live fields the incoming provider never had', () => {
		const claude = agent({ harnessControlMode: 'native' });
		const next = applySwap(claude, 'codex');
		expect(next.harnessControlMode).toBeUndefined();
	});

	it('reads the overrides a provider would restore without touching the agent', () => {
		const claude = agent({ customModel: 'opus' });
		const codex = applySwap(claude, 'codex');

		expect(providerOverridesFor(codex, 'claude-code')).toEqual({ customModel: 'opus' });
		expect(providerOverridesFor(codex, 'codex')).toEqual({});
		expect(providerOverridesFor(codex, 'codex')).not.toBe(codex.providerOverrides);
	});

	it('returns the live overrides for the current provider and leaves unset ones out', () => {
		const a = agent({ customModel: 'opus', customEffort: undefined });
		expect(providerOverridesFor(a, 'claude-code')).toEqual({ customModel: 'opus' });
	});
});
