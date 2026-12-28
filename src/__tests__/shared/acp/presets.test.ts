import { describe, expect, it } from 'vitest';
import { getAgentDisplayName, PICKABLE_AGENT_IDS } from '../../../shared/agentMetadata';
import {
	ACP_PRESETS,
	acpPresetDescription,
	acpPresetIdFor,
	acpPresetLaunchFields,
	acpPresetProblem,
	getAcpPreset,
} from '../../../shared/acp/presets';

describe('ACP presets', () => {
	it('gives each preset its own id, so a stored id names one agent', () => {
		const ids = ACP_PRESETS.map((preset) => preset.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it('keeps the executable apart from its arguments, as customPath and customArgs are', () => {
		for (const { id, command, args } of ACP_PRESETS) {
			expect(command, id).toMatch(/^[\w.-]+$/);
			for (const arg of args) expect(arg, id).toMatch(/^\S+$/);
		}
	});

	it('fills the executable and the arguments apart, and blanks the arguments it has none of', () => {
		expect(acpPresetLaunchFields(getAcpPreset('gemini-cli')!)).toEqual({
			customPath: 'gemini',
			customArgs: '--acp',
		});
		const bare = ACP_PRESETS.find((preset) => preset.args.length === 0)!;
		expect(acpPresetLaunchFields(bare)).toEqual({ customPath: bare.command, customArgs: '' });
	});

	it('names an https page as the source of every command', () => {
		for (const { id, docsUrl } of ACP_PRESETS) {
			expect(new URL(docsUrl).protocol, id).toBe('https:');
		}
	});

	it('recommends the Maestro provider for the same agent, and only one a user can pick', () => {
		for (const preset of ACP_PRESETS) {
			const { maestroProvider } = preset;
			if (!maestroProvider) {
				expect(acpPresetDescription(preset), preset.id).not.toContain('Maestro');
				continue;
			}
			expect(PICKABLE_AGENT_IDS, preset.id).toContain(maestroProvider);
			expect(acpPresetDescription(preset), preset.id).toContain(
				`${getAgentDisplayName(maestroProvider)} provider`
			);
		}
	});
});

describe('an agent acpPresetId', () => {
	it('is kept for a known preset on an ACP agent only', () => {
		expect(acpPresetIdFor('acp', 'goose')).toBe('goose');
		expect(acpPresetIdFor('opencode', 'opencode')).toBeUndefined();
		expect(acpPresetIdFor('acp', 'nope')).toBeUndefined();
	});

	it('may be cleared on any agent, and is refused by reason otherwise', () => {
		expect(acpPresetProblem(null, 'codex')).toBeNull();
		expect(acpPresetProblem(undefined, 'codex')).toBeNull();
		expect(acpPresetProblem('goose', 'acp')).toBeNull();
		expect(acpPresetProblem('goose', 'codex')).toContain('only applies to ACP agents');
		expect(acpPresetProblem('nope', 'acp')).toContain("Unknown ACP preset 'nope'");
		expect(acpPresetProblem({}, 'acp')).toContain('Unknown ACP preset');
	});

	it('finds no preset for an id this version does not know, such as one a newer Maestro stored', () => {
		expect(getAcpPreset('from-the-future')).toBeUndefined();
		expect(getAcpPreset(undefined)).toBeUndefined();
	});
});
