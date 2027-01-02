import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	acpLaunchChanged,
	acpLaunchId,
	acpSnapshotKey,
	deriveAcpCapabilities,
	mergeAgentCapabilities,
	setAcpRecordSource,
	type AcpCapabilityRecord,
	type NegotiatedAcpCapabilities,
} from '../../../shared/acp/capabilities';
import {
	AGENT_CAPABILITIES,
	agentIdCanReadImages,
	getAgentCapabilities,
	hasCapability,
} from '../../../shared/maestro-lib/providers/capabilities';
import { COPILOT_INITIALIZE, OPENCODE_INITIALIZE } from '../../fixtures/acp-handshakes';

const NOTHING: NegotiatedAcpCapabilities = {
	supportsResume: false,
	supportsReadOnlyMode: false,
	supportsImageInput: false,
	supportsImageInputOnResume: false,
	supportsSlashCommands: false,
	supportsSessionStorage: false,
	supportsCostTracking: false,
	supportsUsageStats: false,
	supportsModelSelection: false,
	supportsAdditionalDirectories: false,
};

describe('deriveAcpCapabilities', () => {
	it('reads the OpenCode handshake', () => {
		expect(deriveAcpCapabilities(OPENCODE_INITIALIZE)).toEqual({
			...NOTHING,
			supportsResume: true,
			supportsImageInput: true,
			supportsImageInputOnResume: true,
			supportsSessionStorage: true,
			supportsAdditionalDirectories: true,
		});
	});

	it('reads the Copilot handshake, which advertises no additional directories', () => {
		expect(deriveAcpCapabilities(COPILOT_INITIALIZE)).toEqual({
			...NOTHING,
			supportsResume: true,
			supportsImageInput: true,
			supportsImageInputOnResume: true,
			supportsSessionStorage: true,
		});
	});

	it.each([
		['an empty capabilities object', { protocolVersion: 1, agentCapabilities: {} }],
		['no capabilities at all', { protocolVersion: 1 }],
		['a response that is not an object', null],
	])('supports nothing for %s', (_label, result) => {
		expect(deriveAcpCapabilities(result)).toEqual(NOTHING);
	});

	it('ignores fields it does not know, and known fields in the wrong shape', () => {
		expect(
			deriveAcpCapabilities({
				protocolVersion: 1,
				agentCapabilities: {
					loadSession: 'yes',
					telepathy: true,
					promptCapabilities: { image: 1, smell: true },
					sessionCapabilities: { list: null, additionalDirectories: false, resume: 'x', fork: {} },
					_meta: { steering: true },
				},
			})
		).toEqual(NOTHING);
	});

	it('resumes through session/resume alone, but lists history only when it can load it', () => {
		const derived = deriveAcpCapabilities({
			agentCapabilities: { sessionCapabilities: { resume: {}, list: {} } },
		});
		expect(derived.supportsResume).toBe(true);
		expect(derived.supportsSessionStorage).toBe(false);
	});

	it('takes commands, usage, cost and models from the live session only', () => {
		expect(
			deriveAcpCapabilities({}, { commands: true, usage: true, cost: true, models: ['fast'] })
		).toEqual({
			...NOTHING,
			supportsSlashCommands: true,
			supportsUsageStats: true,
			supportsCostTracking: true,
			supportsModelSelection: true,
		});
		expect(deriveAcpCapabilities({}, { models: [] }).supportsModelSelection).toBe(false);
	});

	it('offers Read-Only only when the preset names a mode the agent also offers', () => {
		const readOnly = (modes: string[] | undefined, id?: string) =>
			deriveAcpCapabilities({}, { modes: modes?.map((id) => ({ id, name: id })) }, id)
				.supportsReadOnlyMode;
		expect(readOnly(['auto', 'read-only'], 'read-only')).toBe(true);
		expect(readOnly(['auto'], 'read-only')).toBe(false);
		expect(readOnly(undefined, 'read-only')).toBe(false);
		expect(readOnly(['read-only'])).toBe(false);
	});
});

describe('mergeAgentCapabilities', () => {
	const floor = getAgentCapabilities('acp');

	it('answers the floor itself when nothing was negotiated', () => {
		const claude = getAgentCapabilities('claude-code');
		expect(mergeAgentCapabilities(claude, undefined)).toBe(claude);
	});

	it('adds what the agent negotiated and leaves the floor unchanged', () => {
		const merged = mergeAgentCapabilities(floor, deriveAcpCapabilities(OPENCODE_INITIALIZE));
		expect(merged).toEqual({
			...floor,
			supportsResume: true,
			supportsImageInput: true,
			supportsImageInputOnResume: true,
			supportsSessionStorage: true,
			supportsAdditionalDirectories: true,
		});
		expect(floor.supportsResume).toBe(false);
	});

	it('cannot turn on a capability ACP does not negotiate', () => {
		const stored = { ...NOTHING, supportsBatchMode: true, supportsWizard: true };
		expect(mergeAgentCapabilities(floor, stored)).toEqual(floor);
	});
});

describe('acpLaunchId', () => {
	const base = {
		customPath: '/usr/local/bin/opencode',
		customArgs: 'acp',
		customEnvVars: { API_KEY: 'one', HOME: '/a' },
	};

	it('is the same for the same launch, whatever the key order or the values', () => {
		expect(
			acpLaunchId({
				customPath: ' /usr/local/bin/opencode ',
				customArgs: 'acp',
				customEnvVars: { HOME: '/b', API_KEY: 'two' },
			})
		).toBe(acpLaunchId(base));
	});

	it.each([
		['command', { customPath: '/opt/opencode' }],
		['arguments', { customArgs: 'acp --verbose' }],
		['environment names', { customEnvVars: { HOME: '/a' } }],
		['preset', { acpPresetId: 'opencode' }],
	])('differs when the %s differ', (_label, change) => {
		expect(acpLaunchId({ ...base, ...change })).not.toBe(acpLaunchId(base));
	});

	it('ignores a variable whose value is blank, because no launch exports it', () => {
		expect(acpLaunchId({ ...base, customEnvVars: { ...base.customEnvVars, UNSET: ' ' } })).toBe(
			acpLaunchId(base)
		);
	});

	it('shows no argument and no environment value', () => {
		const id = acpLaunchId({
			customPath: 'agent',
			customArgs: '--token s3cret-arg',
			customEnvVars: { API_KEY: 's3cret-env' },
		});
		expect(id).toMatch(/^acp@[0-9a-z.]+$/);
		expect(id).not.toContain('s3cret');
	});
});

describe('capabilities of one agent', () => {
	const images = { toolType: 'acp', customPath: 'opencode', customArgs: 'acp' };
	const textOnly = { toolType: 'acp', customPath: 'other-agent' };
	const record = (negotiated: Partial<NegotiatedAcpCapabilities>): AcpCapabilityRecord => ({
		negotiated: { ...NOTHING, ...negotiated },
		observed: {},
	});

	/** A machine on which `images` reported image input, locally. */
	const install = () => {
		const source = vi.fn((key: string) =>
			key === acpLaunchId(images) ? record({ supportsImageInput: true }) : undefined
		);
		setAcpRecordSource(source);
		return source;
	};

	afterEach(() => setAcpRecordSource(undefined));

	it('does not show one ACP agent what another negotiated', () => {
		install();
		expect(hasCapability(images, 'supportsImageInput')).toBe(true);
		expect(agentIdCanReadImages(images)).toBe(true);
		expect(hasCapability(textOnly, 'supportsImageInput')).toBe(false);
		expect(agentIdCanReadImages(textOnly)).toBe(false);
	});

	it.each([
		['a bare provider id', 'acp'],
		['the same agent on an SSH remote', { ...images, ...remote('r-1') }],
		['an SSH agent with no remote chosen', { ...images, ...remote(null) }],
		['an agent another station runs', { ...images, liftedTo: { stationId: 's' } }],
	])('answers %s with the floor', (_label, subject) => {
		install();
		expect(getAgentCapabilities(subject)).toEqual(AGENT_CAPABILITIES.acp);
	});

	it('keys an SSH agent by its remote, and by nothing once SSH is off', () => {
		expect(acpSnapshotKey({ ...images, ...remote('r-1') })).toBe(`${acpLaunchId(images)}:r-1`);
		expect(
			acpSnapshotKey({ ...images, sessionSshRemoteConfig: { enabled: false, remoteId: 'r-1' } })
		).toBe(acpLaunchId(images));
	});

	it('gives every other provider its own entry and reads no snapshot', () => {
		const source = install();
		const agent = { ...images, toolType: 'claude-code' };
		expect(getAgentCapabilities(agent)).toBe(AGENT_CAPABILITIES['claude-code']);
		expect(getAgentCapabilities('claude-code')).toBe(AGENT_CAPABILITIES['claude-code']);
		expect(source).not.toHaveBeenCalled();
	});

	function remote(remoteId: string | null) {
		return { sessionSshRemoteConfig: { enabled: true, remoteId } };
	}
});

describe('acpLaunchChanged', () => {
	const agent = {
		toolType: 'acp',
		cwd: '/repo',
		customPath: 'gemini',
		customArgs: '--acp',
		customEnvVars: { API_BASE: 'a' },
		sessionSshRemoteConfig: { enabled: false, remoteId: 'r-1' },
	};

	it.each([
		['the provider', { toolType: 'codex' }],
		['the folder', { cwd: '/other' }],
		['the command', { customPath: 'opencode' }],
		['the arguments', { customArgs: 'acp' }],
		['an env var', { customEnvVars: { API_BASE: 'b' } }],
		['the host', { sessionSshRemoteConfig: { enabled: true, remoteId: 'r-1' } }],
	])('is true when %s changes', (_label, change) => {
		expect(acpLaunchChanged(agent, { ...agent, ...change })).toBe(true);
	});

	it('is false for edits that start the same process', () => {
		const same = {
			...agent,
			name: 'Renamed',
			customPath: ' gemini ',
			customEnvVars: { API_BASE: 'a', UNUSED: '' },
			sessionSshRemoteConfig: { enabled: false, remoteId: 'r-2' },
		};
		expect(acpLaunchChanged(agent, same)).toBe(false);
	});

	it('says nothing about another provider', () => {
		const codex = { ...agent, toolType: 'codex' };
		expect(acpLaunchChanged(codex, { ...codex, cwd: '/other' })).toBe(false);
	});
});
