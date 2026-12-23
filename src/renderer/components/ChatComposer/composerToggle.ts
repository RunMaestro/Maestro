import type { Theme, ThinkingMode } from '../../types';
import type { PermissionMode } from '../InputArea/components/ComposerOptionsSheet';
import { turnPillStyles } from '../ui/TurnSettingPills';

export const composerPillClass =
	'items-center whitespace-nowrap text-2xs rounded-full cursor-pointer border focus-ring-inset hover:shadow-[inset_0_0_0_1px_currentColor]';

export const composerToggleClass = `${composerPillClass} inline-flex shrink-0 justify-center gap-1.5`;

/** The toolbar and Prompt Composer share the same states and cached turn colors. */
export function composerToggleStyle(colors: Theme['colors'], mode: ThinkingMode | PermissionMode) {
	if (mode === 'off' || mode === 'standard') {
		return { color: colors.textDim, borderColor: 'transparent' };
	}
	const roles = turnPillStyles(colors);
	const tint = mode === 'sticky' || mode === 'readonly' ? roles.warning : roles.accent;
	return { ...tint, borderColor: tint.color };
}
