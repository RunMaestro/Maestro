/** "Test Connection" of an ACP agent: what it sends, and which answer it shows. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AcpConnectionTest,
	type AcpConnectionTestProps,
} from '../../../../renderer/components/shared/AcpConnectionTest';
import type { AcpConnectionResult } from '../../../../shared/acp/connection-check';
import { mockTheme } from '../../../helpers/mockTheme';

const checkAcpConnection = vi.mocked(window.maestro.agents.checkAcpConnection);
const OK: AcpConnectionResult = {
	ok: true,
	handshake: { name: 'OpenCode', version: '2.5.1', protocolVersion: 1, authMethods: ['Log in'] },
	capabilities: {
		supported: ['supportsImageInput'],
		unsupported: ['supportsReadOnlyMode'],
		unknown: ['supportsCostTracking'],
	},
	modelCount: 40,
	modeCount: 2,
};

const element = (props: Partial<AcpConnectionTestProps> = {}) => (
	<AcpConnectionTest theme={mockTheme} command="opencode" args="acp" envVars={{}} {...props} />
);
const button = () => screen.getByRole('button', { name: /test/i });

// In braces: vitest runs a function that `beforeEach` returns, and a mock is one.
beforeEach(() => {
	checkAcpConnection.mockReset();
});

describe('AcpConnectionTest', () => {
	it('starts nothing by itself, then sends the settings as they would be saved', async () => {
		checkAcpConnection.mockResolvedValue(OK);
		render(
			element({
				command: ' opencode ',
				args: ' ',
				envVars: { KEY: 'v' },
				presetId: 'opencode',
				isSshEnabled: true,
				sshRemoteId: 'r1',
			})
		);
		expect(checkAcpConnection).not.toHaveBeenCalled();
		fireEvent.click(button());
		await screen.findByTestId('acp-connection-ok');
		expect(checkAcpConnection).toHaveBeenCalledExactlyOnceWith({
			customPath: 'opencode',
			customArgs: undefined,
			customEnvVars: { KEY: 'v' },
			acpPresetId: 'opencode',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
		});
	});

	it('tells apart what the agent can do, cannot do, and has not shown yet', async () => {
		checkAcpConnection.mockResolvedValue(OK);
		render(element());
		fireEvent.click(button());
		const result = await screen.findByTestId('acp-connection-ok');
		expect(result).toHaveTextContent('Connected to OpenCode 2.5.1 (ACP version 1).');
		expect(screen.getByLabelText('Supported').closest('li')).toHaveTextContent('Read images');
		expect(screen.getByLabelText('Not supported').closest('li')).toHaveTextContent('Read-Only');
		expect(result).toHaveTextContent('Not known before its first message: Report cost');
		expect(result).toHaveTextContent('Models offered: 40. Modes offered: 2.');
	});

	it('shows why it failed, and which program answered', async () => {
		checkAcpConnection.mockResolvedValue({
			ok: false,
			error: { type: 'auth_expired', message: 'Copilot refused access.' },
			handshake: { name: 'Copilot', authMethods: ['Log in with Copilot CLI'] },
		});
		render(element());
		fireEvent.click(button());
		const result = await screen.findByTestId('acp-connection-failed');
		expect(result).toHaveTextContent('Copilot refused access.');
		expect(result).toHaveTextContent('answered as Copilot');
		expect(result).toHaveTextContent('Log in with Copilot CLI');
	});

	it('shows a test that could not run at all', async () => {
		checkAcpConnection.mockRejectedValue(new Error('the bridge is gone'));
		render(element());
		fireEvent.click(button());
		expect(await screen.findByTestId('acp-connection-failed')).toHaveTextContent(
			'the bridge is gone'
		);
	});

	it('never shows the answer of other settings than those on screen', async () => {
		const first = Promise.withResolvers<AcpConnectionResult>();
		checkAcpConnection.mockReturnValueOnce(first.promise).mockResolvedValueOnce({
			ok: false,
			error: { type: 'unknown', message: 'second answer' },
		});
		const { rerender } = render(element());
		fireEvent.click(button());
		expect(button()).toBeDisabled();

		rerender(element({ args: '--other' }));
		expect(button()).toBeEnabled();
		fireEvent.click(button());
		await screen.findByText('second answer');
		first.resolve(OK);
		await waitFor(() => expect(button()).toBeEnabled());
		expect(screen.getByText('second answer')).toBeInTheDocument();

		rerender(element({ args: '--third' }));
		expect(screen.queryByText('second answer')).not.toBeInTheDocument();
	});

	it.each<[string, Partial<AcpConnectionTestProps>]>([
		['no command', { command: ' ' }],
		['no remote chosen', { isSshEnabled: true }],
	])('cannot run with %s', (_label, props) => {
		render(element(props));
		expect(button()).toBeDisabled();
	});
});
