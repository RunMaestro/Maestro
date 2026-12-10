/**
 * CodeRunButton - the Run button pinned beside a shell fence's copy button.
 * Click runs the command in command mode (as if typed after `!`); Alt-click
 * loads it into the composer for editing. The terminal icon starts a PTY for
 * commands that need keyboard input.
 *
 * The full command line is in the tooltip and the accessible name: the fence
 * can scroll sideways, so the visible text alone may not show everything a
 * click would run.
 */

import { Play, Terminal } from 'lucide-react';
import { isWebDesktop } from '../../utils/runtimeContext';
import type { CodeFenceCommandRequest } from '../../services/codeFenceCommand';
import type { Theme } from '../../types';

interface CodeRunButtonProps {
	command: string;
	theme: Theme;
	onRun: (command: string, mode: CodeFenceCommandRequest['mode']) => void;
}

export function CodeRunButton({ command, theme, onRun }: CodeRunButtonProps) {
	const buttonStyle = {
		backgroundColor: theme.colors.bgActivity,
		color: theme.colors.accent,
		border: `1px solid ${theme.colors.border}`,
	};
	const buttonClass =
		'flex items-center gap-1 px-1.5 py-1 rounded text-xs font-medium opacity-80 hover:opacity-100 transition-opacity';
	return (
		<div className="absolute top-2 right-10 z-10 flex gap-1">
			<button
				type="button"
				onClick={(e) => {
					e.stopPropagation();
					onRun(command, e.altKey ? 'prefill' : 'run');
				}}
				className={buttonClass}
				style={buttonStyle}
				title={`Run in command mode (Alt-click to edit first)\n\n${command}`}
				aria-label={`Run command: ${command}`}
				data-testid="code-run-button"
			>
				<Play className="w-3 h-3" />
				Run
			</button>
			{!isWebDesktop() && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onRun(command, 'terminal');
					}}
					className={buttonClass}
					style={buttonStyle}
					title={`Run in terminal (supports interactive input)\n\n${command}`}
					aria-label={`Run in terminal: ${command}`}
				>
					<Terminal className="w-3 h-3" />
				</button>
			)}
		</div>
	);
}
