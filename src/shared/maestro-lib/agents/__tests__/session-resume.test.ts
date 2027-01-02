import { describe, expect, it } from 'vitest';

import type { NativeSessionBinding } from '../providerSwap';
import {
	assertResumeOwnership,
	resumeSelectionKey,
	SessionResumeRefusedError,
	type ResumeOwnership,
	type ResumeSelectionAgent,
} from '../session-resume';

const binding: NativeSessionBinding = {
	version: 1,
	state: 'bound',
	provider: 'grok',
	nativeSessionId: 's-1',
	accountRef: 'account',
	host: { kind: 'local', identity: 'machine' },
	cwd: '/project',
};
const owned: ResumeOwnership = {
	provider: 'grok',
	agentSessionId: 's-1',
	ownerAgentId: 'agent',
	nativeSessionBinding: binding,
};

describe('assertResumeOwnership', () => {
	it.each<[string, ResumeOwnership]>([
		['a Grok conversation with its owner recorded', owned],
		[
			'a conversation of another provider with no owner recorded',
			{ provider: 'codex', agentSessionId: 's-1' },
		],
		['a conversation whose record names no provider', { provider: undefined, agentSessionId: 's' }],
	])('accepts %s', (_case, conversation) => {
		expect(() => assertResumeOwnership(conversation)).not.toThrow();
	});

	it.each<[string, ResumeOwnership]>([
		['a Grok conversation with no agent recorded', { ...owned, ownerAgentId: undefined }],
		['a Grok conversation with no binding', { ...owned, nativeSessionBinding: undefined }],
		[
			'an owner nobody observed',
			{ ...owned, nativeSessionBinding: { version: 1, state: 'unknown', reason: 'legacy' } },
		],
		['an incomplete owner', { ...owned, nativeSessionBinding: { ...binding, accountRef: '' } }],
		["another conversation's owner", { ...owned, agentSessionId: 's-2' }],
		["another provider's owner", { ...owned, provider: 'codex' }],
	])('refuses %s', (_case, conversation) => {
		expect(() => assertResumeOwnership(conversation)).toThrow(SessionResumeRefusedError);
	});
});

describe('resumeSelectionKey', () => {
	const agent: ResumeSelectionAgent = { id: 'agent', toolType: 'codex', cwd: '/project' };

	it.each<Partial<ResumeSelectionAgent>>([
		{ id: 'other' },
		{ toolType: 'grok' },
		{ cwd: '/other' },
		{ projectRoot: '/other' },
		{ remoteCwd: '/other' },
		{ sshRemoteId: 'server' },
		{ sessionSshRemoteConfig: { enabled: true, remoteId: 'server' } },
		{ customPath: '/bin/codex' },
		{ customArgs: '--verbose' },
		{ customEnvVars: { CODEX_HOME: '/b' } },
	])('changes with %j', (patch) => {
		expect(resumeSelectionKey({ ...agent, ...patch })).not.toBe(resumeSelectionKey(agent));
	});

	it('stays the same for a change that resumes the same conversation', () => {
		const renamed = { ...agent, name: 'Renamed', customModel: 'other' };
		expect(resumeSelectionKey(renamed)).toBe(resumeSelectionKey(agent));
	});
});
