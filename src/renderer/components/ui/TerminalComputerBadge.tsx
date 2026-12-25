/**
 * TerminalComputerBadge - the name of the computer a terminal tab's shell is on.
 *
 * Agents on this computer and on others sit side by side, and a login typed into the wrong shell
 * signs in the wrong computer. So every terminal, tab chip or tiled pane, says where it is.
 */

import type { Theme } from '../../types';
import { MiniBadge } from './MiniBadge';

export interface TerminalComputerBadgeProps {
	/** From `terminalTabComputer()`. Nothing is drawn until the shell has started once. */
	computer: string | undefined;
	theme: Theme;
}

export function TerminalComputerBadge({ computer, theme }: TerminalComputerBadgeProps) {
	if (!computer) return null;
	return (
		<MiniBadge
			label={computer}
			theme={theme}
			color={theme.colors.textDim}
			title={`This terminal runs on ${computer}`}
			className="truncate max-w-[9rem] normal-case"
			testId="terminal-computer"
		/>
	);
}
