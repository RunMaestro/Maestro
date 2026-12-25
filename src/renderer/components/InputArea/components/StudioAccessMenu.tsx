import type { RefObject } from 'react';
import { Check } from 'lucide-react';
import type { Theme } from '../../../types';
import type { PermissionMode } from './ComposerOptionsSheet';
import { getPermissionModeLabel } from '../../../../shared/agentMetadata';
import { AnchoredMenuPopover } from '../../ui/AnchoredMenuPopover';

export const ACCESS_EXPLANATIONS: Record<PermissionMode, string> = {
	full: 'Edits files and runs commands without asking',
	standard: 'Asks you before it edits files or runs commands',
	readonly: 'Reads and plans, and changes nothing',
};

/** What the agent may do on this thread, each choice with what it means. */
export function StudioAccessMenu({
	theme,
	anchorRef,
	agentId,
	current,
	hasStandard,
	onSelect,
	onClose,
}: {
	theme: Theme;
	anchorRef: RefObject<HTMLElement>;
	agentId?: string;
	current: PermissionMode;
	hasStandard: boolean;
	onSelect: (mode: PermissionMode) => void;
	onClose: () => void;
}) {
	const modes: PermissionMode[] = hasStandard
		? ['full', 'standard', 'readonly']
		: ['full', 'readonly'];
	return (
		<AnchoredMenuPopover
			theme={theme}
			anchorRef={anchorRef}
			onClose={onClose}
			ariaLabel="What the agent may do"
			placement="above"
			align="start"
			gap={6}
			data-studio-access-menu
		>
			{modes.map((mode) => (
				<button
					key={mode}
					type="button"
					role="menuitem"
					aria-current={mode === current || undefined}
					onClick={() => {
						onSelect(mode);
						onClose();
						anchorRef.current?.focus();
					}}
					style={{ color: theme.colors.textMain }}
				>
					<Check
						className="w-3.5 h-3.5 shrink-0"
						style={{ visibility: mode === current ? undefined : 'hidden' }}
						aria-hidden="true"
					/>
					<span>
						<span className="block">{getPermissionModeLabel(mode, agentId)}</span>
						<span className="block" style={{ color: theme.colors.textDim }}>
							{ACCESS_EXPLANATIONS[mode]}
						</span>
					</span>
				</button>
			))}
		</AnchoredMenuPopover>
	);
}
