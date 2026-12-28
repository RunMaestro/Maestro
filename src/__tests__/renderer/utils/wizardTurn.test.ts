import { describe, expect, it } from 'vitest';
import {
	wizardHasOwnCommand,
	wizardTurnAccess,
	wizardTurnNamesAccess,
} from '../../../renderer/utils/wizardTurn';

describe('wizard turn access', () => {
	it.each(['grok', 'acp'])('names the access of each %s turn', (agentType) => {
		expect(wizardTurnNamesAccess(agentType)).toBe(true);
		expect(wizardTurnAccess(agentType, 'discovery')).toEqual({
			permissionMode: 'readonly',
			readOnlyMode: true,
		});
		expect(wizardTurnAccess(agentType, 'generation')).toEqual({ permissionMode: 'full' });
	});

	it('leaves a provider whose arguments carry the access alone', () => {
		expect(wizardTurnAccess('claude-code', 'discovery')).toEqual({});
		expect(wizardTurnAccess('claude-code', 'generation')).toEqual({});
	});

	it('takes a command of the agent in place of a detected provider', () => {
		expect(wizardHasOwnCommand('acp', '/bin/agent')).toBe(true);
		expect(wizardHasOwnCommand('acp', '  ')).toBe(false);
		expect(wizardHasOwnCommand('claude-code', '/bin/claude')).toBe(false);
	});
});
