import { afterEach, describe, expect, it } from 'vitest';
import { acpHistoryGap, acpHistoryOwner, opensAgentSessions } from '../../../shared/acp/history';
import {
	acpSnapshotKey,
	deriveAcpCapabilities,
	setAcpRecordSource,
	type AcpCapabilityRecord,
} from '../../../shared/acp/capabilities';

const agent = { id: 'agent-1', toolType: 'acp', customPath: 'my-agent' };
const reports = (methods: { load?: boolean; list?: boolean }) =>
	deriveAcpCapabilities({
		protocolVersion: 1,
		agentCapabilities: {
			loadSession: methods.load === true,
			sessionCapabilities: methods.list ? { list: {} } : {},
		},
	});

describe('acpHistoryGap', () => {
	it('is nothing for an agent that reported both methods, and for other providers', () => {
		expect(acpHistoryGap(agent, reports({ load: true, list: true }))).toBeUndefined();
		expect(acpHistoryGap({ toolType: 'codex' })).toBeUndefined();
		expect(acpHistoryGap(null)).toBeUndefined();
	});

	it('is nothing on an SSH remote, where the same agent has its own report', () => {
		const remote = { ...agent, sessionSshRemoteConfig: { enabled: true, remoteId: 'r' } };
		expect(acpHistoryGap(remote, reports({ load: true, list: true }))).toBeUndefined();
	});

	it.each([{ load: true }, { list: true }, {}])(
		'names both methods when the agent reported only %o',
		(methods) => {
			const gap = acpHistoryGap(agent, reports(methods));
			expect(gap?.description).toContain('session/list');
			expect(gap?.description).toContain('session/load');
		}
	);

	it('gives a different reason for each case the user can act on', () => {
		const both = reports({ load: true, list: true });
		const titles = [
			acpHistoryGap(agent, undefined),
			acpHistoryGap(agent, reports({})),
			acpHistoryGap({ ...agent, liftedTo: 'station' }, both),
		].map((gap) => gap?.title);
		expect(titles).not.toContain(undefined);
		expect(new Set(titles).size).toBe(3);
	});
});

describe('acpHistoryOwner', () => {
	afterEach(() => setAcpRecordSource(undefined));

	it('names the owner only for an ACP agent that has history to give', () => {
		expect(acpHistoryOwner(agent)).toEqual({});
		const record = {
			negotiated: reports({ load: true, list: true }),
		} as unknown as AcpCapabilityRecord;
		setAcpRecordSource((key) => (key === acpSnapshotKey(agent) ? record : undefined));
		expect(acpHistoryOwner(agent)).toEqual({ ownerAgentId: 'agent-1' });
		expect(acpHistoryOwner({ ...agent, toolType: 'codex' })).toEqual({});
		expect(acpHistoryOwner(undefined)).toEqual({});
	});
});

describe('opensAgentSessions', () => {
	it('opens for an ACP agent with no list, so the browser can say why', () => {
		expect(opensAgentSessions('acp', false)).toBe(true);
		expect(opensAgentSessions('terminal', false)).toBe(false);
		expect(opensAgentSessions('codex', true)).toBe(true);
	});
});
