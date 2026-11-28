/**
 * Edit Agent > SSH > Hosted agent: the switch turns on only once the remote passes the host check,
 * the card names what blocks it with the button that fixes it, and the switch opens the existing
 * Move to Host / Move Back flows instead of moving anything itself.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedAgentSection } from '../../../../renderer/components/NewInstanceModal/HostedAgentSection';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { DesktopHostStatusAnswer } from '../../../../main/federation/host-status';
import type { SshRemoteConfig } from '../../../../shared/types';
import { mockTheme } from '../../../helpers/mockTheme';

const agentLift = vi.hoisted(() => ({
	checkRemoteHost: vi.fn(),
	requestMoveToHost: vi.fn(),
	requestMoveBackFromHost: vi.fn(),
	setupRemoteHostFromWindow: vi.fn(),
}));
vi.mock('../../../../renderer/services/agentLift', () => agentLift);

const remote = { id: 'r1', name: 'build', host: 'build', enabled: true } as SshRemoteConfig;
const sshAgent = {
	id: 'a1',
	name: 'Banaco Bot',
	sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
};

function report(
	hostedAgents: string,
	extra: Record<string, unknown> = {}
): DesktopHostStatusAnswer {
	return {
		ok: true,
		report: {
			remote: { id: 'r1', name: 'build' },
			installed: hostedAgents !== 'not-installed',
			running: true,
			hostVersion: '1.1.3-RC',
			localVersion: '1.1.3-RC',
			skew: 'none',
			hostedAgents,
			minHostVersion: '1.1.1-RC',
			...extra,
		},
	} as DesktopHostStatusAnswer;
}

function renderSection(session: Record<string, unknown> = sshAgent, draftRemoteId = 'r1') {
	return render(
		<HostedAgentSection
			theme={mockTheme}
			session={session as never}
			sshRemotes={[remote]}
			draftRemoteId={draftRemoteId}
		/>
	);
}

const toggle = () => screen.getByRole('switch', { name: "Run on build's Maestro host" });

describe('HostedAgentSection', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useSettingsStore.setState({ federationHostedAgents: true });
	});

	it('renders nothing for a local agent', () => {
		const { container } = renderSection({ id: 'a1', name: 'x' }, '');
		expect(container).toBeEmptyDOMElement();
	});

	it('explains Remote vs Hosted and turns on once the check passes', async () => {
		agentLift.checkRemoteHost.mockResolvedValue(report('supported'));
		renderSection();
		expect(screen.getByTestId('hosted-agent-section')).toHaveTextContent(
			'Stops when this machine sleeps'
		);
		await waitFor(() =>
			expect(screen.getByTestId('hosted-agent-status')).toHaveTextContent(
				'Ready: Maestro 1.1.3-RC on build.'
			)
		);
		expect(agentLift.checkRemoteHost).toHaveBeenCalledWith('r1');
		fireEvent.click(toggle());
		expect(agentLift.requestMoveToHost).toHaveBeenCalledWith('a1');
	});

	it('never dials while hosted agents are off, and offers the switch that turns them on', () => {
		useSettingsStore.setState({ federationHostedAgents: false });
		renderSection();
		expect(agentLift.checkRemoteHost).not.toHaveBeenCalled();
		expect(toggle()).toBeDisabled();
		fireEvent.click(screen.getByRole('button', { name: 'Turn On Hosted Agents' }));
		expect(useSettingsStore.getState().federationHostedAgents).toBe(true);
	});

	it('keeps the switch off for a host older than the minimum, and upgrades it', async () => {
		agentLift.checkRemoteHost.mockResolvedValue(
			report('too-old', { hostVersion: '1.0.4', skew: 'remote-older' })
		);
		agentLift.setupRemoteHostFromWindow.mockResolvedValue({ ok: true });
		renderSection();
		await waitFor(() => expect(screen.getByText('Upgrade Host')).toBeTruthy());
		expect(toggle()).toBeDisabled();
		expect(screen.getByTestId('hosted-agent-status')).toHaveTextContent('older than 1.1.1-RC');
		await act(async () => {
			fireEvent.click(screen.getByText('Upgrade Host'));
		});
		expect(agentLift.setupRemoteHostFromWindow).toHaveBeenCalledWith('r1', { restart: true });
		expect(agentLift.checkRemoteHost).toHaveBeenCalledTimes(2);
	});

	it('asks to save first when the picked remote is not the saved one', () => {
		renderSection(sshAgent, 'r2');
		expect(screen.getByTestId('hosted-agent-status')).toHaveTextContent(
			'Save the SSH remote change first.'
		);
		expect(toggle()).toBeDisabled();
	});

	it('shows a hosted agent on, and opens Move Back when switched off', () => {
		renderSection({
			...sshAgent,
			liftedTo: { peer: 'build', agentId: 'h1', at: 1 },
		});
		expect(toggle()).toHaveAttribute('aria-checked', 'true');
		expect(agentLift.checkRemoteHost).not.toHaveBeenCalled();
		fireEvent.click(toggle());
		expect(agentLift.requestMoveBackFromHost).toHaveBeenCalledWith('a1', 'Banaco Bot', 'build');
	});
});
