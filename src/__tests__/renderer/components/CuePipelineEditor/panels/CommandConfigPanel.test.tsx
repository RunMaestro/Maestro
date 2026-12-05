import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import {
	CommandConfigPanel,
	rewriteShellTemplateVarsToEnv,
} from '../../../../../renderer/components/CuePipelineEditor/panels/CommandConfigPanel';
import { THEMES } from '../../../../../renderer/constants/themes';
import { flushAllPendingEdits } from '../../../../../renderer/hooks/cue/pendingEditsRegistry';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import type { Session } from '../../../../../renderer/types';
import type {
	CommandNodeData,
	CuePipelineSessionInfo,
	PipelineNode,
} from '../../../../../shared/cue-pipeline-types';

const theme = THEMES['dracula'];

function makeCommandNode(data: Partial<CommandNodeData>): PipelineNode {
	return {
		id: 'cmd-1',
		type: 'command',
		position: { x: 0, y: 0 },
		data: {
			name: 'lint',
			mode: 'shell',
			shell: '',
			owningSessionId: '',
			owningSessionName: '',
			...data,
		} satisfies CommandNodeData,
	};
}

const sessions: CuePipelineSessionInfo[] = [
	{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' },
	{ id: 'sess-b', name: 'Bravo', toolType: 'codex' },
];

describe('CommandConfigPanel owning-session picker', () => {
	it('renders the picker when the command is unbound', () => {
		render(
			<CommandConfigPanel
				node={makeCommandNode({ owningSessionId: '' })}
				theme={theme}
				sessions={sessions}
				onUpdateNode={vi.fn()}
			/>
		);

		expect(screen.getByText('Choose an owning agent')).toBeInTheDocument();
		// Picker is a ThemedSelect - closed by default; its trigger shows the placeholder
		expect(screen.getByText('Select an agent…')).toBeInTheDocument();
		// Opening the menu exposes each session as an option
		fireEvent.click(screen.getByText('Select an agent…'));
		expect(screen.getByText(/Alpha · claude-code/)).toBeInTheDocument();
		expect(screen.getByText(/Bravo · codex/)).toBeInTheDocument();
	});

	it('writes owningSessionId and owningSessionName when the user picks an agent', () => {
		const onUpdateNode = vi.fn();
		render(
			<CommandConfigPanel
				node={makeCommandNode({ owningSessionId: '' })}
				theme={theme}
				sessions={sessions}
				onUpdateNode={onUpdateNode}
			/>
		);

		// Open the picker and choose Bravo
		fireEvent.click(screen.getByText('Select an agent…'));
		fireEvent.click(screen.getByText(/Bravo · codex/));

		expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', {
			owningSessionId: 'sess-b',
			owningSessionName: 'Bravo',
		});
	});

	it('hides the picker once the command is bound and shows the read-only pill', () => {
		render(
			<CommandConfigPanel
				node={makeCommandNode({ owningSessionId: 'sess-a', owningSessionName: 'Alpha' })}
				theme={theme}
				sessions={sessions}
				onUpdateNode={vi.fn()}
			/>
		);

		expect(screen.queryByText('Choose an owning agent')).not.toBeInTheDocument();
		expect(screen.getByText('Alpha')).toBeInTheDocument();
		expect(screen.getByText(/project root provides cwd/i)).toBeInTheDocument();
		expect(screen.getByTitle('Unbind to pick a different session')).toBeInTheDocument();
	});

	it('alphabetizes the agent picker options regardless of input order', () => {
		const unsorted: CuePipelineSessionInfo[] = [
			{ id: 'sess-z', name: 'Zulu', toolType: 'claude-code' },
			{ id: 'sess-c', name: 'charlie', toolType: 'codex' },
			{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' },
			{ id: 'sess-b', name: 'Bravo', toolType: 'codex' },
		];

		render(
			<CommandConfigPanel
				node={makeCommandNode({ owningSessionId: '' })}
				theme={theme}
				sessions={unsorted}
				onUpdateNode={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByText('Select an agent…'));

		// All four real options should render; their DOM order should be
		// alphabetical (case-insensitive) - Alpha, Bravo, charlie, Zulu -
		// not the input order (Zulu, charlie, Alpha, Bravo).
		const optionLabels = screen
			.getAllByRole('option')
			.map((el) => el.textContent ?? '')
			.filter((t) => t !== 'Select an agent…');
		expect(optionLabels).toEqual([
			'Alpha · claude-code',
			'Bravo · codex',
			'charlie · codex',
			'Zulu · claude-code',
		]);
	});

	it('renders a filter input in the agent picker and narrows by label', () => {
		const many: CuePipelineSessionInfo[] = [
			{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' },
			{ id: 'sess-b', name: 'Bravo', toolType: 'codex' },
			{ id: 'sess-c', name: 'Charlie', toolType: 'claude-code' },
		];

		render(
			<CommandConfigPanel
				node={makeCommandNode({ owningSessionId: '' })}
				theme={theme}
				sessions={many}
				onUpdateNode={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByText('Select an agent…'));
		const filter = screen.getByPlaceholderText('Filter agents…');
		expect(filter).toBeInTheDocument();

		fireEvent.change(filter, { target: { value: 'char' } });
		expect(screen.getByRole('option', { name: /Charlie · claude-code/ })).toBeInTheDocument();
		expect(screen.queryByRole('option', { name: /Alpha/ })).not.toBeInTheDocument();
		expect(screen.queryByRole('option', { name: /Bravo/ })).not.toBeInTheDocument();
	});

	it('clears the owning session when the user clicks Change', () => {
		const onUpdateNode = vi.fn();
		render(
			<CommandConfigPanel
				node={makeCommandNode({ owningSessionId: 'sess-a', owningSessionName: 'Alpha' })}
				theme={theme}
				sessions={sessions}
				onUpdateNode={onUpdateNode}
			/>
		);

		fireEvent.click(screen.getByText('Change'));

		expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', {
			owningSessionId: '',
			owningSessionName: '',
		});
	});
});

describe('CommandConfigPanel agent messages', () => {
	it('offers AI agents as message targets while allowing terminal agents to own shell commands', () => {
		const allSessions = [...sessions, { id: 'terminal-1', name: 'Terminal', toolType: 'terminal' }];
		render(
			<CommandConfigPanel
				node={makeCommandNode({ mode: 'cli', cliNewTab: true })}
				theme={theme}
				sessions={allSessions}
				onUpdateNode={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Owning agent' }));
		expect(screen.getByRole('option', { name: 'Terminal · terminal' })).toBeInTheDocument();
		fireEvent.click(screen.getByRole('option', { name: 'Alpha · claude-code' }));
		fireEvent.click(screen.getByRole('button', { name: 'Target agent' }));
		expect(screen.getByRole('option', { name: 'Alpha · claude-code' })).toBeInTheDocument();
		expect(screen.queryByRole('option', { name: 'Terminal · terminal' })).not.toBeInTheDocument();
	});

	it('starts a new agent message in a fresh tab owned by the selected agent', () => {
		const onUpdateNode = vi.fn();
		render(
			<CommandConfigPanel
				node={makeCommandNode({ owningSessionId: 'sess-a', owningSessionName: 'Alpha' })}
				theme={theme}
				sessions={sessions}
				onUpdateNode={onUpdateNode}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Agent message' }));
		expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', {
			mode: 'cli',
			cliCommand: 'send',
			cliTarget: 'sess-a',
			cliNewTab: true,
		});
	});

	it('keeps existing agent messages on their current tab until the new-tab option is selected', () => {
		const onUpdateNode = vi.fn();
		render(
			<CommandConfigPanel
				node={makeCommandNode({
					mode: 'cli',
					owningSessionId: 'sess-a',
					owningSessionName: 'Alpha',
					cliTarget: 'sess-a',
				})}
				theme={theme}
				sessions={sessions}
				onUpdateNode={onUpdateNode}
			/>
		);

		const checkbox = screen.getByRole('checkbox', { name: 'Run in a new agent tab' });
		expect(checkbox).not.toBeChecked();
		fireEvent.click(checkbox);
		expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', { cliNewTab: true });
	});

	it.each([undefined, false, true])(
		'preserves an existing new-tab setting of %s when switching to shell and back',
		(cliNewTab) => {
			const onUpdateNode = vi.fn();
			const data: Partial<CommandNodeData> = {
				mode: 'cli',
				owningSessionId: 'sess-a',
				owningSessionName: 'Alpha',
				cliTarget: 'sess-b',
				cliNewTab,
			};
			const { rerender } = render(
				<CommandConfigPanel
					node={makeCommandNode(data)}
					theme={theme}
					sessions={sessions}
					onUpdateNode={onUpdateNode}
				/>
			);

			fireEvent.click(screen.getByRole('button', { name: 'Agent message' }));
			expect(onUpdateNode).not.toHaveBeenCalled();
			fireEvent.click(screen.getByRole('button', { name: 'Shell command' }));
			expect(onUpdateNode).toHaveBeenLastCalledWith('cmd-1', {
				mode: 'shell',
				cliCommand: undefined,
			});
			rerender(
				<CommandConfigPanel
					node={makeCommandNode({ ...data, mode: 'shell' })}
					theme={theme}
					sessions={sessions}
					onUpdateNode={onUpdateNode}
				/>
			);
			fireEvent.click(screen.getByRole('button', { name: 'Agent message' }));
			expect(onUpdateNode).toHaveBeenLastCalledWith('cmd-1', {
				mode: 'cli',
				cliCommand: 'send',
				cliTarget: 'sess-b',
				cliNewTab,
			});
		}
	);

	it('leaves a terminal-owned message target empty so an AI agent can be selected', () => {
		const onUpdateNode = vi.fn();
		render(
			<CommandConfigPanel
				node={makeCommandNode({ owningSessionId: 'terminal-1', owningSessionName: 'Terminal' })}
				theme={theme}
				sessions={[...sessions, { id: 'terminal-1', name: 'Terminal', toolType: 'terminal' }]}
				onUpdateNode={onUpdateNode}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Shell command' }));
		expect(onUpdateNode).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole('button', { name: 'Agent message' }));
		expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', {
			mode: 'cli',
			cliCommand: 'send',
			cliTarget: '',
			cliNewTab: true,
		});
	});

	it('flushes the chosen target and slash command with template arguments before saving', () => {
		const onUpdateNode = vi.fn();
		render(
			<CommandConfigPanel
				node={makeCommandNode({
					mode: 'cli',
					owningSessionId: 'sess-a',
					owningSessionName: 'Alpha',
					cliTarget: 'sess-a',
					cliNewTab: true,
				})}
				theme={theme}
				sessions={sessions}
				onUpdateNode={onUpdateNode}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Target agent' }));
		fireEvent.click(screen.getByRole('option', { name: 'Bravo · codex' }));
		fireEvent.change(screen.getByRole('textbox', { name: 'Slash command or message (optional)' }), {
			target: { value: '/triage {{CUE_GH_NUMBER}}' },
		});
		act(() => flushAllPendingEdits());

		expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', { cliTarget: 'sess-b' });
		expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', {
			cliMessage: '/triage {{CUE_GH_NUMBER}}',
		});
		expect(screen.getByRole('checkbox', { name: 'Run in a new agent tab' })).toBeChecked();
	});
});

describe('CommandConfigPanel quote-aware shell template safe fix', () => {
	it('preserves unquoted, double-quoted, single-quoted, ANSI-C, and comment shell contexts', () => {
		// Unquoted -> wrapped in double quotes
		expect(rewriteShellTemplateVarsToEnv('npm run lint -- {{CUE_FILE_PATH}}')).toBe(
			'npm run lint -- "$CUE_FILE_PATH"'
		);
		// Inside single quotes -> closes single quote, expands in double quotes, reopens single quote
		expect(rewriteShellTemplateVarsToEnv("echo 'file {{CUE_FILE_PATH}}'")).toBe(
			`echo 'file '"$CUE_FILE_PATH"''`
		);
		// Inside double quotes -> expands without inserting nested quotes that cause word splitting
		expect(rewriteShellTemplateVarsToEnv('echo "file {{CUE_FILE_PATH}}"')).toBe(
			'echo "file $CUE_FILE_PATH"'
		);
		// Inside double quotes before an identifier char -> uses braces to avoid variable name collision
		expect(rewriteShellTemplateVarsToEnv('echo "{{CUE_FILE_PATH}}_backup"')).toBe(
			'echo "${CUE_FILE_PATH}_backup"'
		);
		// Escaped quotes inside double quotes do not exit double-quote mode
		expect(rewriteShellTemplateVarsToEnv('echo "say \\"hi\\" {{CUE_FILE_PATH}}"')).toBe(
			'echo "say \\"hi\\" $CUE_FILE_PATH"'
		);
		// ANSI-C quoting $'...'
		expect(rewriteShellTemplateVarsToEnv("printf $'line\\n{{CUE_FILE_PATH}}'")).toBe(
			`printf $'line\\n'"$CUE_FILE_PATH"$''`
		);
		// Comments are left untouched
		expect(rewriteShellTemplateVarsToEnv('echo ok # {{CUE_FILE_PATH}}')).toBe(
			'echo ok # {{CUE_FILE_PATH}}'
		);
	});

	it('applies the quote-aware safe fix when clicking the inline floor notice button', () => {
		const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
		Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
		try {
			const onUpdateNode = vi.fn();
			render(
				<CommandConfigPanel
					node={makeCommandNode({
						mode: 'shell',
						shell: "echo 'file {{CUE_FILE_PATH}}'",
						owningSessionId: 'sess-a',
						owningSessionName: 'Alpha',
					})}
					theme={theme}
					sessions={sessions}
					onUpdateNode={onUpdateNode}
				/>
			);

			fireEvent.click(screen.getByTestId('cue-policy-floor-safe-fix'));
			expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', {
				shell: `echo 'file '"$CUE_FILE_PATH"''`,
			});
		} finally {
			if (originalPlatformDescriptor) {
				Object.defineProperty(process, 'platform', originalPlatformDescriptor);
			}
		}
	});

	it('cancels pending debounced shell edits when applying the safe fix so neither timer nor flush reverts it', () => {
		const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
		Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
		vi.useFakeTimers();
		const onUpdateNode = vi.fn();
		try {
			render(
				<CommandConfigPanel
					node={makeCommandNode({
						mode: 'shell',
						shell: '',
						owningSessionId: 'sess-a',
						owningSessionName: 'Alpha',
					})}
					theme={theme}
					sessions={sessions}
					onUpdateNode={onUpdateNode}
				/>
			);

			const textarea = screen.getByPlaceholderText(/CUE_FILE_PATH/);
			fireEvent.change(textarea, {
				target: { value: 'npm run lint -- {{CUE_FILE_PATH}}' },
			});
			// Apply safe fix BEFORE the 300ms debounce fires
			fireEvent.click(screen.getByTestId('cue-policy-floor-safe-fix'));

			expect(onUpdateNode).toHaveBeenCalledTimes(1);
			expect(onUpdateNode).toHaveBeenLastCalledWith('cmd-1', {
				shell: 'npm run lint -- "$CUE_FILE_PATH"',
			});

			// Neither advancing past 300ms nor flushing pending edits on Save may revert the fix
			act(() => {
				vi.advanceTimersByTime(500);
				flushAllPendingEdits();
			});
			expect(onUpdateNode).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
			if (originalPlatformDescriptor) {
				Object.defineProperty(process, 'platform', originalPlatformDescriptor);
			}
		}
	});

	describe('platform-aware shell guidance and safe-fix gating', () => {
		const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

		afterEach(() => {
			if (originalPlatformDescriptor) {
				Object.defineProperty(process, 'platform', originalPlatformDescriptor);
			}
			act(() => {
				useSessionStore.setState({ sessions: [] });
			});
		});

		it('hides POSIX safe-fix button and shows Windows cmd.exe env var guidance for local Windows targets', () => {
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			render(
				<CommandConfigPanel
					node={makeCommandNode({
						mode: 'shell',
						shell: 'npm run lint -- {{CUE_FILE_PATH}}',
						owningSessionId: 'sess-a',
						owningSessionName: 'Alpha',
					})}
					theme={theme}
					sessions={sessions}
					onUpdateNode={vi.fn()}
				/>
			);

			expect(screen.getByTestId('command-shell-floor-notice')).toBeInTheDocument();
			expect(screen.queryByTestId('cue-policy-floor-safe-fix')).not.toBeInTheDocument();
			expect(screen.getByText(/Windows cmd\.exe/i)).toBeInTheDocument();
			expect(screen.getAllByText(/%CUE_FILE_PATH%/).length).toBeGreaterThanOrEqual(1);
			expect(screen.queryByText('"$CUE_FILE_PATH"')).not.toBeInTheDocument();
		});

		it('retains POSIX safe-fix button on Windows hosts when the owning session runs on an SSH remote', () => {
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			useSessionStore.setState({
				sessions: [
					{
						id: 'sess-ssh',
						name: 'RemoteLinux',
						toolType: 'claude-code',
						sshRemoteId: 'remote-1',
					} as unknown as Session,
				],
			});

			const onUpdateNode = vi.fn();
			render(
				<CommandConfigPanel
					node={makeCommandNode({
						mode: 'shell',
						shell: 'npm run lint -- {{CUE_FILE_PATH}}',
						owningSessionId: 'sess-ssh',
						owningSessionName: 'RemoteLinux',
					})}
					theme={theme}
					sessions={[...sessions, { id: 'sess-ssh', name: 'RemoteLinux', toolType: 'claude-code' }]}
					onUpdateNode={onUpdateNode}
				/>
			);

			expect(screen.getByTestId('cue-policy-floor-safe-fix')).toBeInTheDocument();
			expect(screen.getByText('"$CUE_FILE_PATH"')).toBeInTheDocument();
			fireEvent.click(screen.getByTestId('cue-policy-floor-safe-fix'));
			expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', {
				shell: 'npm run lint -- "$CUE_FILE_PATH"',
			});
		});
	});
});
