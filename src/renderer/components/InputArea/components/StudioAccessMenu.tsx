import type { RefObject } from 'react';
import { Check } from 'lucide-react';
import type { Theme } from '../../../types';
import type { PermissionMode } from './ComposerOptionsSheet';
import { ACCESS_EXPLANATIONS, ACCESS_ICONS } from './accessExplanations';
import { getPermissionModeLabel } from '../../../../shared/agentMetadata';
import { AnchoredMenuPopover } from '../../ui/AnchoredMenuPopover';
import { COMPOSER_CARD } from '../../../utils/composerCard';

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
			clearOf={COMPOSER_CARD}
			gap={6}
			data-studio-access-menu
		>
			{modes.map((mode) => {
				const Icon = ACCESS_ICONS[mode];
				return (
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
						<Icon
							className="w-4 h-4 shrink-0"
							style={{ color: theme.colors.textDim }}
							aria-hidden="true"
						/>
						<span className="flex-1">
							<span className="block">{getPermissionModeLabel(mode, agentId)}</span>
							<span className="block" style={{ color: theme.colors.textDim }}>
								{ACCESS_EXPLANATIONS[mode]}
							</span>
						</span>
						{mode === current && <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
					</button>
				);
			})}
		</AnchoredMenuPopover>
	);
}
