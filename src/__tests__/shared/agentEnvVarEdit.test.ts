import { describe, it, expect } from 'vitest';
import {
	HOST_HELD_ENV_VALUE,
	agentEnvVarDraft,
	applyAgentEnvVarChanges,
	carryEnvVarsAcrossProviderSwitch,
	diffAgentEnvVarDraft,
	listAgentEnvVars,
	parseAgentEnvVarChanges,
	refreshOwnEnvVars,
} from '../../shared/agentEnvVarEdit';

const stored = {
	customEnvVars: { CODEX_HOME: '/Users/me/.codex-a', MY_API: 'hunter2' },
	customEnvVarsDisabled: { OPENAI_API_KEY: 'sk-parked' },
};

/** What the browser does (list, edit the draft, diff) and then what the host does with it. */
function roundTrip(edit: (draft: ReturnType<typeof agentEnvVarDraft>) => void) {
	const entries = listAgentEnvVars(stored);
	const draft = agentEnvVarDraft(entries);
	edit(draft);
	const changes = diffAgentEnvVarDraft(entries, draft.enabled, draft.disabled);
	return { changes, result: applyAgentEnvVarChanges(stored, parseAgentEnvVarChanges(changes)) };
}

describe('agentEnvVarEdit', () => {
	it('lists names and account directories, never another value', () => {
		const entries = listAgentEnvVars(stored);
		expect(entries).toEqual([
			{ key: 'CODEX_HOME', enabled: true, value: '/Users/me/.codex-a' },
			{ key: 'MY_API', enabled: true },
			{ key: 'OPENAI_API_KEY', enabled: false },
		]);
		expect(JSON.stringify(entries)).not.toMatch(/hunter2|sk-parked/);
	});

	it('holds back an account directory variable that does not hold a path', () => {
		expect(listAgentEnvVars({ customEnvVars: { CODEX_HOME: 'sk-pasted-here' } })).toEqual([
			{ key: 'CODEX_HOME', enabled: true },
		]);
	});

	it('sends nothing for an untouched draft', () => {
		expect(roundTrip(() => {}).changes).toEqual([]);
	});

	it('changes, adds, removes and toggles by key and keeps values it never saw', () => {
		const { changes, result } = roundTrip((draft) => {
			draft.enabled.CODEX_HOME = '/Users/me/.codex-b';
			draft.enabled.NEW_VAR = '1';
			draft.enabled.OPENAI_API_KEY = draft.disabled.OPENAI_API_KEY;
			delete draft.disabled.OPENAI_API_KEY;
			delete draft.enabled.MY_API;
		});
		expect(changes).toContainEqual({ key: 'OPENAI_API_KEY', enabled: true });
		expect(result).toEqual({
			enabled: {
				CODEX_HOME: '/Users/me/.codex-b',
				NEW_VAR: '1',
				OPENAI_API_KEY: 'sk-parked',
			},
			disabled: {},
		});
	});

	it('refuses to save the placeholder as a value', () => {
		expect(() =>
			roundTrip((draft) => {
				draft.enabled.RENAMED = draft.enabled.MY_API;
				delete draft.enabled.MY_API;
			})
		).toThrow(/full value for RENAMED/);
		expect(() =>
			roundTrip((draft) => {
				draft.enabled.MY_API += 'x';
			})
		).toThrow(/full value for MY_API/);
		expect(() => parseAgentEnvVarChanges([{ key: 'A', value: HOST_HELD_ENV_VALUE }])).toThrow();
	});

	it('refuses malformed changes and a toggle of a variable the host no longer has', () => {
		expect(() => parseAgentEnvVarChanges({ CODEX_HOME: '/x' })).toThrow();
		expect(() => parseAgentEnvVarChanges([{ key: 'BAD NAME', value: 'x' }])).toThrow();
		expect(() => parseAgentEnvVarChanges([{ key: 'A', value: 1 }])).toThrow();
		expect(() => applyAgentEnvVarChanges({}, [{ key: 'GONE', enabled: false }])).toThrow(/GONE/);
	});

	it('keeps the copy of an agent this client created in step with its edit', () => {
		expect(refreshOwnEnvVars(undefined, { A: '1' })).toBeUndefined();
		expect(
			refreshOwnEnvVars(
				{ A: '1', SECRET: 's' },
				{ A: '2', SECRET: HOST_HELD_ENV_VALUE, OTHER: HOST_HELD_ENV_VALUE }
			)
		).toEqual({ A: '2', SECRET: 's' });
	});

	it('drops that copy once it is empty, so spawns inherit the provider variables again', () => {
		expect(refreshOwnEnvVars({ A: '1' }, {})).toBeUndefined();
		expect(refreshOwnEnvVars({ A: '1' }, { OTHER: HOST_HELD_ENV_VALUE })).toBeUndefined();
		expect(refreshOwnEnvVars({ A: '1' }, {}, true)).toEqual({});
		// An unnamed row left in the editor is not a variable.
		expect(refreshOwnEnvVars({ A: '1' }, { '': '' })).toBeUndefined();
		expect(refreshOwnEnvVars({ A: '1' }, { '': '' }, true)).toEqual({});
	});

	it('does not take an inherited property for a saved value', () => {
		expect(
			refreshOwnEnvVars({ A: '1' }, { A: '1', constructor: HOST_HELD_ENV_VALUE } as never)
		).toEqual({ A: '1' });
	});

	it('keeps the parked fields a client edited in the save that switched the provider', () => {
		const before = {
			toolType: 'claude-code' as const,
			customModel: 'opus',
			customEnvVars: { A: '1' },
		};
		const sent = {
			toolType: 'codex' as const,
			providerOverrides: { 'claude-code': { customModel: 'sonnet' } },
		};
		const seen = { toolType: 'claude-code' as const, customModel: 'opus' };
		const merged = { toolType: 'codex' as const, customEnvVars: { A: '1' } };
		expect(carryEnvVarsAcrossProviderSwitch(merged, before, sent, seen)).toEqual({
			toolType: 'codex',
			providerOverrides: { 'claude-code': { customModel: 'sonnet', customEnvVars: { A: '1' } } },
		});
		// A save that leaves the provider alone is not touched.
		expect(carryEnvVarsAcrossProviderSwitch(before, before, {}, {})).toBe(before);
	});
});
