/**
 * The run settings between a conductor and a host: one patch, the same keys on the wire, and a host
 * that refuses a value it could not run with instead of storing it.
 */
import { describe, expect, it } from 'vitest';

import type { AgentPatch } from '../../client/types';
import { agentPatchFromConfig } from '../../runtime/server-requests';
import type { AgentRecord } from '../../store/records';
import { applyAgentConfigPatch, buildAgentConfigPatch } from '../rules';

const codex: AgentRecord = { id: 'a', name: 'A', toolType: 'codex', cwd: '/w' };

describe('run settings', () => {
	const patch: AgentPatch = {
		additionalDirectories: [{ path: '/data', read: true, write: false }],
		retryOnAvailabilityErrors: false,
		retryOnTokenExhaustion: false,
		codexAutoResetOnExhaustion: true,
		cyberAccessProgram: null,
	};

	it('reach the host record under their own names, and null clears one', () => {
		const wire = JSON.parse(JSON.stringify(buildAgentConfigPatch(patch).patch));
		expect(agentPatchFromConfig(wire)).toEqual(patch);
		const stored = applyAgentConfigPatch(codex, wire);
		expect(stored).toMatchObject({
			ok: true,
			value: { additionalDirectories: patch.additionalDirectories, retryOnTokenExhaustion: false },
		});
		const cleared = applyAgentConfigPatch(stored.ok ? stored.value : codex, {
			additionalDirectories: null,
		});
		expect(cleared.ok && cleared.value).not.toHaveProperty('additionalDirectories');
	});

	it.each([
		['a list with a row that names no path', codex, { additionalDirectories: [{ read: true }] }],
		['a switch that is not a boolean', codex, { retryOnTokenExhaustion: 'false' }],
		['an unknown program', codex, { cyberAccessProgram: 'nope' }],
		[
			'any program on another provider',
			{ ...codex, toolType: 'claude-code' },
			{ cyberAccessProgram: 'daybreak_blue' },
		],
	])('refuses %s, and stores nothing of the patch', (_what, agent, bad) => {
		expect(applyAgentConfigPatch(agent, { customModel: 'm', ...bad })).toMatchObject({
			ok: false,
		});
	});
});
