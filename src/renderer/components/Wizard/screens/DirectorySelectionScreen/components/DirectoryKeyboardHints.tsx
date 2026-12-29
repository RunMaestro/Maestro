import type { Theme } from '../../../../../types';
import { Keycap } from '../../../../ui/Keycap';

export function DirectoryKeyboardHints({ theme }: { theme: Theme }): JSX.Element {
	return (
		<div data-shortcut-hint="" className="flex justify-center gap-6">
			<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
				<Keycap theme={theme} size="sm">
					Tab
				</Keycap>
				Navigate
			</span>
			<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
				<Keycap theme={theme} size="sm">
					Enter
				</Keycap>
				Continue
			</span>
			<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
				<Keycap theme={theme} size="sm">
					Esc
				</Keycap>
				Exit Wizard
			</span>
		</div>
	);
}
