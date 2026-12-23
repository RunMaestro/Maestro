import type { Theme } from '../../../../../types';
import { ShortcutKeys } from '../../../../ui/ShortcutKeys';
import { Keycap } from '../../../../ui/Keycap';

interface AgentSelectionFooterProps {
	theme: Theme;
	canProceed: boolean;
	onContinue: () => void;
}

export function AgentSelectionFooter({
	theme,
	canProceed,
	onContinue,
}: AgentSelectionFooterProps): JSX.Element {
	return (
		<div className="flex flex-col items-center gap-4">
			<button
				onClick={onContinue}
				disabled={!canProceed}
				className="px-8 py-2.5 rounded-lg font-medium transition-all focus:outline-none focus:ring-2 focus:ring-offset-2 whitespace-nowrap"
				style={{
					backgroundColor: canProceed ? theme.colors.accent : theme.colors.border,
					color: canProceed ? theme.colors.accentForeground : theme.colors.textDim,
					cursor: canProceed ? 'pointer' : 'not-allowed',
					opacity: canProceed ? 1 : 0.6,
					['--tw-ring-color' as any]: theme.colors.accent,
					['--tw-ring-offset-color' as any]: theme.colors.bgMain,
				}}
			>
				Continue
			</button>

			{/* Keyboard legend - a phone has no keyboard, so the phone stylesheet
			    retires anything carrying data-shortcut-hint. */}
			<div className="flex justify-center gap-6" data-shortcut-hint="">
				<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
					<ShortcutKeys theme={theme} keys={['←', '→', '↑', '↓']} size="sm" />
					Navigate
				</span>
				<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
					<Keycap theme={theme} size="sm">
						Tab
					</Keycap>
					Fields
				</span>
				<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
					<Keycap theme={theme} size="sm">
						Enter
					</Keycap>
					Continue
				</span>
			</div>
		</div>
	);
}
