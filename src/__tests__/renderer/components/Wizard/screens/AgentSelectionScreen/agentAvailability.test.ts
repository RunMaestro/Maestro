import { describe, expect, it } from 'vitest';
import {
	countSelectableAgentTiles,
	hasSshConnectionFailure,
	isAgentAvailable,
	needsAgentCommand,
	selectVisibleAgentTiles,
} from '../../../../../../renderer/components/Wizard/screens/AgentSelectionScreen/utils/agentAvailability';
import type { AgentConfig } from '../../../../../../renderer/types';

const detected = (id: string, available: boolean, error?: string) =>
	({ id, name: id, available, error }) as AgentConfig & { error?: string };
const tile = (id: string) => ({ id, name: id, supported: true, description: '' });

describe('an ACP agent in the wizard picker', () => {
	const agents = [detected('acp', false), detected('claude-code', true), detected('codex', false)];
	const tiles = ['acp', 'claude-code', 'codex'].map(tile);

	it('can always be picked, because there is no program of its own to find', () => {
		expect(selectVisibleAgentTiles(tiles, agents, false).map(({ id }) => id)).toEqual([
			'acp',
			'claude-code',
		]);
		expect(countSelectableAgentTiles(tiles, agents)).toBe(2);
	});

	it('cannot be picked when it was not listed, as with ACP Agents switched off', () => {
		expect(isAgentAvailable([detected('claude-code', true)], 'acp')).toBe(false);
	});

	it('does not hide that the remote could not be reached', () => {
		const unreachable = agents.map(({ id }) => detected(id, false, 'Connection refused'));
		expect(hasSshConnectionFailure(unreachable, true)).toBe(true);
	});

	it('needs a command until its own is set, and no other provider does', () => {
		expect(needsAgentCommand('acp', null, '')).toBe(true);
		expect(needsAgentCommand('acp', 'acp', '  ')).toBe(true);
		expect(needsAgentCommand('acp', 'acp', 'goose')).toBe(false);
		// The path on file is Claude's.
		expect(needsAgentCommand('acp', 'claude-code', '/bin/claude')).toBe(true);
		expect(needsAgentCommand('codex', null, '')).toBe(false);
	});
});
