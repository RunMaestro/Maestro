import { afterEach, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StudioStart } from '../../../../renderer/components/TerminalOutput/components/StudioStart';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { Session } from '../../../../renderer/types';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';

const said = (id: string, timestamp: number, text: string) =>
	createMockAITab({ id, logs: [{ id: `${id}-log`, timestamp, source: 'stdout', text }] });
const inApp = (id: string, overrides: Partial<Session>) =>
	createMockSession({ id, name: id, cwd: '/srv/app', projectRoot: '/srv/app', ...overrides });

afterEach(() => useSessionStore.setState({ sessions: [] }));

it('names the newest answer of each thread in this folder on this computer', () => {
	useSessionStore.setState({
		sessions: [
			inApp('fresh', {}),
			inApp('agent', { aiTabs: [said('one', 200, 'Shipped.'), said('two', 100, 'Started.')] }),
			inApp('remote', {
				aiTabs: [said('far', 300, 'Deployed.')],
				sessionSshRemoteConfig: { enabled: true, remoteId: 'build-box' },
			}),
		],
	});
	render(<StudioStart sessionId="fresh" />);
	expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
		'Shipped.agent',
	]);
});
