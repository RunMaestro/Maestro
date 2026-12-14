/**
 * The Move to Host window after the move: the success page outlives the agent's status change to
 * hosted, promises "keeps working" only once the remote confirms it, and names Cue only while its
 * Encore Feature is on.
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const services = vi.hoisted(() => ({
	planMoveToHost: vi.fn(),
	moveAgentToHost: vi.fn(),
	notifyMovedToHost: vi.fn(),
	checkRemoteHost: vi.fn(),
	setupRemoteHostFromWindow: vi.fn(),
	turnOnHostingForRemote: vi.fn(),
}));
const jumpToAgent = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/services/agentLift', () => services);
vi.mock('../../../renderer/services/agentNavigation', () => ({ jumpToAgent }));

import { MoveToHostModal } from '../../../renderer/components/MoveToHostModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { AgentFederationStatus } from '../../../renderer/utils/peerMirrorView';
import { mockTheme } from '../../helpers/mockTheme';

const SSH_READY = {
	kind: 'ssh',
	remoteId: 'r1',
	hostReady: true,
	peer: { name: 'build-box' },
} as unknown as AgentFederationStatus;
const HOSTED = { kind: 'hosted' } as unknown as AgentFederationStatus;

const result = {
	dryRun: false,
	target: 'build-box:h1',
	queued: 2,
	notices: ['Some settings did not reach the host'],
	plan: {
		agent: { id: 's1', name: 'docs', provider: 'claude-code' },
		peer: 'build-box',
		remote: { id: 'r1', name: 'build-box' },
		cwd: '/srv/docs',
		env: { sent: [], secretsSent: [], withheld: ['API_TOKEN'] },
		tabs: [{ id: 't1', name: 'one', entries: 1 }],
		queued: ['q1', 'q2'],
		stays: [],
	},
};

const onClose = vi.fn();
const view = (status: AgentFederationStatus) => (
	<LayerStackProvider>
		<MoveToHostModal
			theme={mockTheme}
			sessionId="s1"
			agentName="docs"
			status={status}
			onClose={onClose}
		/>
	</LayerStackProvider>
);

async function move() {
	const rendered = render(view(SSH_READY));
	await act(async () => {});
	await act(async () => {
		fireEvent.click(screen.getByRole('button', { name: 'Move to Host' }));
	});
	// The mirror reports the agent hosted from here on.
	rendered.rerender(view(HOSTED));
	return rendered;
}

beforeEach(() => {
	vi.clearAllMocks();
	services.planMoveToHost.mockResolvedValue({ ok: true, result, planText: 'plan' });
	services.moveAgentToHost.mockResolvedValue({ ok: true, result, planText: 'plan' });
	services.checkRemoteHost.mockResolvedValue({ ok: true, report: {} });
	const { encoreFeatures } = useSettingsStore.getState();
	useSettingsStore.setState({ encoreFeatures: { ...encoreFeatures, maestroCue: false } });
});

describe('MoveToHostModal after the move', () => {
	it('stays open on the success page and opens the agent from it', async () => {
		await move();
		expect(onClose).not.toHaveBeenCalled();
		expect(services.notifyMovedToHost).toHaveBeenCalledWith(result, { popup: false });
		const page = screen.getByTestId('move-to-host-done');
		expect(page).toHaveTextContent('1 tab and 2 queued messages moved with it.');
		expect(page).toHaveTextContent('It keeps working.');
		expect(page).toHaveTextContent('API_TOKEN');
		expect(page).toHaveTextContent('Some settings did not reach the host');
		expect(page).not.toHaveTextContent('Cue');
		expect(screen.queryByTestId('move-to-host-setup')).toBeNull();

		fireEvent.click(screen.getByTestId('move-to-host-open-agent'));
		expect(onClose).toHaveBeenCalled();
		expect(jumpToAgent).toHaveBeenCalledWith('s1');
	});

	it.each([
		[
			{ ok: true, report: { linger: false, lingerFix: 'sudo loginctl enable-linger me' } },
			'sudo loginctl enable-linger me',
		],
		[{ ok: false, code: 'SSH', error: 'ssh timed out' }, 'ssh timed out'],
	])('makes no promise when the host may stop or was not checked', async (answer, text) => {
		services.checkRemoteHost.mockResolvedValue(answer);
		await move();
		expect(screen.getByTestId('move-to-host-stay-up-warning')).toHaveTextContent(text);
		expect(screen.getByTestId('move-to-host-done')).not.toHaveTextContent('It keeps working.');
	});

	it('pops the outcome up when the window was closed during the move', async () => {
		let finish: (answer: unknown) => void = () => {};
		services.moveAgentToHost.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const { unmount } = await move();
		unmount();
		await act(async () => finish({ ok: true, result, planText: 'plan' }));
		expect(services.notifyMovedToHost).toHaveBeenCalledWith(result, { popup: true });
	});

	it('names Cue while its Encore Feature is on', async () => {
		const { encoreFeatures } = useSettingsStore.getState();
		useSettingsStore.setState({ encoreFeatures: { ...encoreFeatures, maestroCue: true } });
		await move();
		expect(screen.getByTestId('move-to-host-done')).toHaveTextContent('Cue run there too');
	});
});
