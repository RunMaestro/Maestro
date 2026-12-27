/**
 * HostCommand - a command the user must run themselves on another computer.
 *
 * For an agent on a paired station: Maestro can open no shell there, and the same command run on
 * this computer would change this computer (a login replaces its account). So the dialog names the
 * host and gives the command to copy, whole, never truncated.
 */

import { Check, Copy, Terminal as TerminalIcon } from 'lucide-react';
import { useCopiedFeedback } from '../../hooks/ui/useCopiedFeedback';
import { copyTextWithFlash } from '../../utils/inlineCodeCopy';
import type { Theme } from '../../types';

export interface HostCommandProps {
	theme: Theme;
	hostName: string;
	command: string;
	/** What to type once the command is up, for a login that needs a second step. */
	followUp?: string;
	testId?: string;
}

export function HostCommand({ theme, hostName, command, followUp, testId }: HostCommandProps) {
	const { copied, runCopy } = useCopiedFeedback();
	const CopyIcon = copied ? Check : Copy;
	return (
		<div className="flex flex-col gap-2" data-testid={testId}>
			<p className="text-sm leading-relaxed select-text" style={{ color: theme.colors.textMain }}>
				This agent runs on <strong>{hostName}</strong>, and Maestro cannot open a terminal there.
				Run this command in a terminal on <strong>{hostName}</strong>, not on this computer:
			</p>
			<div
				className="flex items-center gap-2 text-xs font-mono px-3 py-2 rounded border"
				style={{
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
					backgroundColor: theme.colors.bgMain,
				}}
			>
				<TerminalIcon className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.accent }} />
				<span className="flex-1 min-w-0 break-all select-text">{command}</span>
				<button
					type="button"
					onClick={() => void runCopy(() => copyTextWithFlash(command))}
					className="inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap px-2 py-1 rounded border hover:bg-white/5 transition-colors"
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				>
					<CopyIcon className="w-3.5 h-3.5" />
					{copied ? 'Copied' : 'Copy'}
				</button>
			</div>
			{followUp && (
				<p className="text-xs select-text" style={{ color: theme.colors.textDim }}>
					Then type {followUp}
				</p>
			)}
		</div>
	);
}
