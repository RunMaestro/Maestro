/**
 * The mode pill: `LOCAL`, `REMOTE`, or `HOSTED`, and a hover card that explains the difference
 * and names the next step for a remote (SSH) agent.
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
	FederationBadge,
	federationBadgeCopy,
	hostedConnectionTone,
} from '../../../../renderer/components/SessionList/FederationBadge';
import { formatTimestamp } from '../../../../shared/formatters';
import { mockTheme } from '../../../helpers/mockTheme';

describe('federationBadgeCopy', () => {
	it('labels the three modes LOCAL, REMOTE, and HOSTED', () => {
		expect(federationBadgeCopy({ kind: 'local' }).label).toBe('LOCAL');
		expect(federationBadgeCopy({ kind: 'ssh', hostReady: false, canFederate: false }).label).toBe(
			'REMOTE'
		);
		expect(federationBadgeCopy({ kind: 'hosted', peerName: 'build' }).label).toBe('HOSTED');
		expect(federationBadgeCopy({ kind: 'local' }).lines).toEqual(['Runs on this machine.']);
	});

	it('says when a remote agent could not reach its remote', () => {
		const copy = federationBadgeCopy({
			kind: 'ssh',
			remoteName: 'build',
			connectionFailed: true,
			hostReady: false,
			canFederate: true,
		});
		expect(copy.lines[0]).toBe('Could not reach build over SSH.');
	});

	it('explains a hosted agent in one line', () => {
		const copy = federationBadgeCopy({ kind: 'hosted', peerName: 'build' });
		expect(copy.label).toBe('HOSTED');
		expect(copy.title).toBe('Hosted on build');
		expect(copy.lines[0]).toBe('Runs on the remote. Keeps working while this machine sleeps.');
		// Connected: no status line.
		expect(
			federationBadgeCopy({ kind: 'hosted', peerName: 'build', connection: 'connected' }).lines
		).toHaveLength(1);
	});

	it("says when a hosted agent's host is out of reach, and why", () => {
		const down = federationBadgeCopy({
			kind: 'hosted',
			peerName: 'build',
			connection: 'lost',
			error: 'ssh timed out',
		});
		expect(down.lines.slice(1)).toEqual([
			'Not connected. Showing the last known state. Quick Actions > Reconnect Host: build.',
			'ssh timed out',
		]);
		const pending = federationBadgeCopy({
			kind: 'hosted',
			peerName: 'build',
			connection: 'reconnecting',
		});
		expect(pending.lines.at(-1)).toBe('Connecting to build.');
	});

	it('explains an SSH agent in two lines and names the next step', () => {
		const base = { kind: 'ssh' as const, remoteName: 'build', hostingOn: true };
		const install = federationBadgeCopy({ ...base, hostReady: false, canFederate: true });
		expect(install.label).toBe('REMOTE');
		expect(install.title).toBe('Remote on build');
		expect(install.lines).toEqual([
			'Runs over SSH. Stops when this machine sleeps.',
			'To keep it running, right-click > Move to Host (sets up a host first).',
		]);

		const ready = federationBadgeCopy({ ...base, hostReady: true, canFederate: true });
		expect(ready.lines.at(-1)).toBe('To keep it running, right-click > Move to Host.');

		const remoteOff = federationBadgeCopy({ ...base, hostReady: false, canFederate: false });
		expect(remoteOff.lines.at(-1)).toBe(
			"To keep it running, turn on Hosted agents in this remote's SSH Hosts settings."
		);
	});

	it('names the app-wide switch when hosted agents are off, never the word Federation', () => {
		const copy = federationBadgeCopy({
			kind: 'ssh',
			remoteName: 'build',
			hostReady: false,
			canFederate: false,
			hostingOn: false,
		});
		expect(copy.lines.at(-1)).toBe(
			'To keep it running, turn on Settings > SSH Hosts > Run hosted agents on their host.'
		);
		const all = [copy, federationBadgeCopy({ kind: 'hosted', peerName: 'b', connection: 'lost' })];
		for (const c of all) expect([c.title, ...c.lines].join(' ')).not.toMatch(/federation/i);
	});
});

describe('hostedConnectionTone', () => {
	it('reads connected as live, (re)connecting or unknown as pending, anything else as down', () => {
		expect(hostedConnectionTone('connected')).toBe('live');
		expect(hostedConnectionTone('reconnecting')).toBe('pending');
		expect(hostedConnectionTone('connecting')).toBe('pending');
		expect(hostedConnectionTone(undefined)).toBe('pending');
		expect(hostedConnectionTone('lost')).toBe('down');
		expect(hostedConnectionTone('host-down')).toBe('down');
	});
});

describe('FederationBadge', () => {
	it('shows the label and the explanation on hover', () => {
		render(
			<FederationBadge
				theme={mockTheme}
				mode={{ kind: 'ssh', remoteName: 'build', hostReady: false, canFederate: true }}
			/>
		);
		const badge = screen.getByTestId('federation-badge-ssh');
		expect(badge).toHaveTextContent('REMOTE');
		fireEvent.mouseEnter(badge.parentElement as HTMLElement);
		expect(screen.getByTestId('federation-badge-card')).toHaveTextContent('Remote on build');
	});

	it('turns red with the reason and the fix when automatic hosting is blocked', () => {
		render(
			<FederationBadge
				theme={mockTheme}
				mode={{
					kind: 'ssh',
					remoteName: 'build',
					hostReady: true,
					canFederate: true,
					auto: {
						state: 'blocked',
						reason: 'Claude Code is not available.',
						fix: 'Install Claude Code.',
					},
				}}
			/>
		);
		const badge = screen.getByTestId('federation-badge-ssh');
		fireEvent.mouseEnter(badge.parentElement as HTMLElement);
		expect(screen.getByTestId('federation-badge-card')).toHaveTextContent(
			'Claude Code is not available.'
		);
		expect(screen.getByTestId('federation-badge-fix')).toHaveTextContent(
			'To fix: Install Claude Code.'
		);
	});

	it('says an agent moves on its own while automatic hosting waits on it', () => {
		const copy = federationBadgeCopy({
			kind: 'ssh',
			hostReady: true,
			canFederate: true,
			auto: { state: 'waiting', reason: 'A turn is running.' },
		});
		expect(copy.lines.at(-1)).toBe("Moving to the remote's host automatically. A turn is running.");
		expect(copy.blocked).toBeUndefined();
	});

	describe('remote reachability', () => {
		const ssh = { kind: 'ssh' as const, remoteName: 'build', hostReady: false, canFederate: true };
		const since = new Date(2026, 10, 13, 9, 30).getTime();

		it('stays amber with no strike while the remote is reachable', () => {
			render(<FederationBadge theme={mockTheme} mode={ssh} />);
			const badge = screen.getByTestId('federation-badge-ssh');
			expect(badge).toHaveTextContent('REMOTE');
			expect(badge).toHaveStyle({ color: mockTheme.colors.warning });
			expect(badge.style.textDecoration).toBe('');
			fireEvent.mouseEnter(badge.parentElement as HTMLElement);
			expect(screen.queryByTestId('federation-badge-unreachable')).toBeNull();
		});

		it('turns the same chip red and strikes the label when the remote is down', () => {
			render(
				<FederationBadge
					theme={mockTheme}
					mode={{
						...ssh,
						unreachable: { remoteName: 'build', since, message: 'Connection refused.' },
					}}
				/>
			);
			const badge = screen.getByTestId('federation-badge-ssh');
			expect(badge).toHaveTextContent('REMOTE');
			expect(badge).toHaveStyle({ color: mockTheme.colors.error });
			expect(badge.style.textDecoration).toBe('line-through');
			fireEvent.mouseEnter(badge.parentElement as HTMLElement);
			const line = screen.getByTestId('federation-badge-unreachable');
			expect(line).toHaveTextContent(
				`Can't reach "build" over SSH since ${formatTimestamp(since)}. Connection refused.`
			);
			expect(line).toHaveStyle({ color: mockTheme.colors.error });
		});

		it('leaves the reason off when the probe gave none', () => {
			const copy = federationBadgeCopy({ ...ssh, unreachable: { remoteName: 'build', since } });
			expect(copy.unreachable).toBe(
				`Can't reach "build" over SSH since ${formatTimestamp(since)}.`
			);
			expect(federationBadgeCopy(ssh).unreachable).toBeUndefined();
		});
	});
});
