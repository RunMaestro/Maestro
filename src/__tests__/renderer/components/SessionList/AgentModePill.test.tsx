/**
 * The Left Bar row's SSH chip reads the SSH outage store passively: a down remote turns it red
 * and struck through, and nothing else. It must never surface the outage dialog.
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentModePill } from '../../../../renderer/components/SessionList/AgentModePill';
import { useSshOutageStore } from '../../../../renderer/stores/sshOutageStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { THEMES } from '../../../../renderer/constants/themes';
import { AA_CONTRAST, contrastRatio, cssColorToHex } from '../../../../shared/colorContrast';

const session = {
	id: 'agent-1',
	liftedTo: undefined,
	sshRemoteId: undefined,
	sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1', workingDirOverride: undefined },
};

const downEvent = {
	remoteId: 'remote-1',
	remoteName: 'build-box',
	reachable: false,
	message: 'Connection timed out.',
	since: Date.now() - 60_000,
};

afterEach(() => {
	useSshOutageStore.setState({ outages: {} });
});

describe('AgentModePill', () => {
	it('keeps Local readable independently of the selection color behind it', () => {
		const local = { id: 'local' };
		const { rerender } = render(<AgentModePill theme={THEMES.dracula} session={local} />);
		for (const theme of Object.values(THEMES)) {
			rerender(<AgentModePill theme={theme} session={local} />);
			const badge = screen.getByTestId('federation-badge-local');
			const { color, backgroundColor } = getComputedStyle(badge);
			const text = cssColorToHex(color);
			const fill = cssColorToHex(backgroundColor);
			if (!text || !fill) throw new Error(`Expected opaque Local colors in ${theme.id}`);
			expect(contrastRatio(text, fill), theme.id).toBeGreaterThanOrEqual(AA_CONTRAST);
		}
	});

	it('shows the amber, unstruck chip while the remote is reachable', () => {
		render(<AgentModePill theme={mockTheme} session={session} />);
		const badge = screen.getByTestId('federation-badge-ssh');
		expect(badge).toHaveStyle({ color: mockTheme.colors.warning });
		expect(badge.style.textDecoration).toBe('');
	});

	it('turns red and struck through when its remote is down, without surfacing the dialog', () => {
		useSshOutageStore.getState().applyReachability(downEvent);
		render(<AgentModePill theme={mockTheme} session={session} />);

		const badge = screen.getByTestId('federation-badge-ssh');
		expect(badge).toHaveTextContent('REMOTE');
		expect(badge).toHaveStyle({ color: mockTheme.colors.error });
		expect(badge.style.textDecoration).toBe('line-through');

		fireEvent.mouseEnter(badge.parentElement as HTMLElement);
		expect(screen.getByTestId('federation-badge-unreachable')).toHaveTextContent(
			/^Can't reach "build-box" over SSH since .+\. Connection timed out\.$/
		);

		const outage = useSshOutageStore.getState().outages['remote-1'];
		expect(outage.surfaced).toBe(false);
		expect(outage.dismissed).toBe(false);
	});

	it('ignores an outage on a different remote', () => {
		useSshOutageStore.getState().applyReachability({ ...downEvent, remoteId: 'remote-2' });
		render(<AgentModePill theme={mockTheme} session={session} />);
		expect(screen.getByTestId('federation-badge-ssh')).toHaveStyle({
			color: mockTheme.colors.warning,
		});
	});

	it('goes back to amber when the remote recovers', () => {
		useSshOutageStore.getState().applyReachability(downEvent);
		render(<AgentModePill theme={mockTheme} session={session} />);
		expect(screen.getByTestId('federation-badge-ssh').style.textDecoration).toBe('line-through');

		act(() => {
			useSshOutageStore
				.getState()
				.applyReachability({ ...downEvent, reachable: true, since: Date.now() });
		});
		const badge = screen.getByTestId('federation-badge-ssh');
		expect(badge).toHaveStyle({ color: mockTheme.colors.warning });
		expect(badge.style.textDecoration).toBe('');
	});
});
