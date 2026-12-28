/**
 * The one predicate that hides a provider while its Encore Feature is off.
 */
import { describe, expect, it, vi } from 'vitest';
import {
	enabledProviderIds,
	enabledProviders,
	isProviderEnabled,
	providerDisabledReason,
} from '../../shared/providerEncoreGate';
import { AGENT_IDS } from '../../shared/agentIds';

const ON = { acpAgents: true };

describe('providerEncoreGate', () => {
	it.each([undefined, null, {}, { acpAgents: false }, 'broken'])(
		'keeps the ACP agent hidden for %o and every other provider listed',
		(flags) => {
			expect(enabledProviderIds(AGENT_IDS, flags)).toEqual(AGENT_IDS.filter((id) => id !== 'acp'));
		}
	);

	it('lists every provider, in the same order, once the feature is on', () => {
		expect(enabledProviderIds(AGENT_IDS, ON)).toEqual([...AGENT_IDS]);
		expect(enabledProviders([{ id: 'acp' }, { id: 'codex' }], ON)).toHaveLength(2);
	});

	it('names the feature and the way back in the refusal, and says nothing when it may run', () => {
		expect(providerDisabledReason('acp', {})).toMatch(/ACP Agents is turned off.*acp-agents/);
		expect(providerDisabledReason('acp', ON)).toBeUndefined();
		expect(providerDisabledReason('codex', {})).toBeUndefined();
	});

	it('reads a lazy flag source only for a gated provider', () => {
		const read = vi.fn(() => ON);
		expect(isProviderEnabled('claude-code', read)).toBe(true);
		expect(read).not.toHaveBeenCalled();
		expect(isProviderEnabled('acp', read)).toBe(true);
		expect(read).toHaveBeenCalledOnce();
	});
});
