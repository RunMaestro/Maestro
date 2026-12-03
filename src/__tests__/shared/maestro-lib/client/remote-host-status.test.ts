/**
 * Tests for src/shared/maestro-lib/client/remote-host-status.ts: the one report behind
 * `maestro-cli remote-host status` and Edit Agent > SSH's Hosted agent switch, and whether a
 * remote's Maestro is new enough to run hosted agents.
 */

import { describe, it, expect } from 'vitest';
import {
	MIN_HOSTED_AGENT_HOST_VERSION,
	buildRemoteHostStatusReport,
	describeHostedAgentSupport,
	hostedAgentSupportFor,
} from '../../../../shared/maestro-lib/client/remote-host-status';

const remote = { id: 'r1', name: 'Build box' };

describe('hostedAgentSupportFor', () => {
	it('names a remote with no Maestro, and one that reported no version', () => {
		expect(hostedAgentSupportFor(false, '9.9.9')).toBe('not-installed');
		expect(hostedAgentSupportFor(true)).toBe('version-unknown');
		expect(hostedAgentSupportFor(true, '')).toBe('version-unknown');
	});

	it('judges the version against the minimum, prerelease and case included', () => {
		expect(hostedAgentSupportFor(true, MIN_HOSTED_AGENT_HOST_VERSION)).toBe('supported');
		expect(hostedAgentSupportFor(true, MIN_HOSTED_AGENT_HOST_VERSION.toLowerCase())).toBe(
			'supported'
		);
		expect(hostedAgentSupportFor(true, '1.1.1')).toBe('supported');
		expect(hostedAgentSupportFor(true, '1.1.2-RC')).toBe('supported');
		expect(hostedAgentSupportFor(true, 'v2.0.0')).toBe('supported');
		expect(hostedAgentSupportFor(true, '1.1.0')).toBe('too-old');
		expect(hostedAgentSupportFor(true, '1.0.9')).toBe('too-old');
	});
});

describe('buildRemoteHostStatusReport', () => {
	it('reports a remote with no Maestro as not installed, with its fix', () => {
		const report = buildRemoteHostStatusReport(
			remote,
			{ installed: false, fix: 'Install maestro-cli' },
			'1.2.0'
		);
		expect(report).toEqual({
			remote,
			localVersion: '1.2.0',
			minHostVersion: MIN_HOSTED_AGENT_HOST_VERSION,
			installed: false,
			fix: 'Install maestro-cli',
			skew: 'unknown',
			hostedAgents: 'not-installed',
		});
	});

	it('judges the CLI version when no host runs', () => {
		const report = buildRemoteHostStatusReport(
			remote,
			{ installed: true, running: false, launcher: 'path', cliVersion: '1.0.0' },
			'1.2.0'
		);
		expect(report).toMatchObject({ running: false, cliVersion: '1.0.0', hostedAgents: 'too-old' });
	});

	it("judges the running host's version over the CLI's, and never carries the token", () => {
		const report = buildRemoteHostStatusReport(
			remote,
			{
				installed: true,
				running: true,
				launcher: 'path',
				cliVersion: '1.0.0',
				endpoint: {
					port: 4100,
					token: 'secret-token',
					cliSecret: 'cli-secret',
					version: '1.2.0',
					pid: 42,
				},
			},
			'1.2.0'
		);
		expect(report).toMatchObject({
			running: true,
			hostVersion: '1.2.0',
			pid: 42,
			port: 4100,
			skew: 'none',
			hostedAgents: 'supported',
		});
		expect(JSON.stringify(report)).not.toContain('secret-token');
		expect(JSON.stringify(report)).not.toContain('cli-secret');
	});

	it("falls back to the CLI's version when the running host reports none", () => {
		const report = buildRemoteHostStatusReport(
			remote,
			{
				installed: true,
				running: true,
				launcher: 'path',
				cliVersion: '1.2.0',
				endpoint: { port: 4100, token: 't', pid: 42 },
			},
			'1.2.0'
		);
		expect(report.hostVersion).toBeUndefined();
		expect(report.hostedAgents).toBe('supported');
	});
});

describe('describeHostedAgentSupport', () => {
	it('says what each answer means and what fixes it', () => {
		const base = buildRemoteHostStatusReport(
			remote,
			{ installed: true, running: false, launcher: 'path', cliVersion: '1.2.0' },
			'1.2.0'
		);
		expect(describeHostedAgentSupport(base)).toBe('supported (1.2.0)');
		expect(describeHostedAgentSupport({ ...base, hostedAgents: 'not-installed' })).toMatch(
			/not installed.*Move to Host installs it/
		);
		expect(
			describeHostedAgentSupport({ ...base, cliVersion: '1.0.0', hostedAgents: 'too-old' })
		).toContain(`older than ${MIN_HOSTED_AGENT_HOST_VERSION}`);
		expect(
			describeHostedAgentSupport({
				...base,
				cliVersion: undefined,
				hostedAgents: 'version-unknown',
			})
		).toContain(`needs ${MIN_HOSTED_AGENT_HOST_VERSION} or later`);
	});
});
