import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, Edit2, Save, X } from 'lucide-react';
import type { Theme } from '../../types';
import { getStatusForeground } from '../../../shared/colorContrast';
import { TemplatePromptTextarea } from './TemplatePromptTextarea';

export interface CommandAccordionCardProps {
	theme: Theme;
	command: string;
	/** Optional highlighted/custom command label in display mode; defaults to `command`. */
	commandLabel?: ReactNode;
	descriptionLabel: ReactNode;
	prompt: string;
	/** One-line pills beside the command name. The description gives up its width before they do. */
	badges?: ReactNode;
	isExpanded: boolean;
	onToggleExpand: () => void;
	isEditing: boolean;
	editPrompt: string;
	onEditPromptChange: (value: string) => void;
	/** Optional extra fields rendered above the prompt textarea in edit mode. */
	editFields?: ReactNode;
	promptSizeKey: string;
	onStartEdit: () => void;
	onSaveEdit: () => void;
	onCancelEdit: () => void;
	editTitle?: string;
	/** Optional action buttons rendered before the Edit button when expanded. */
	leadingActions?: ReactNode;
	/** Optional action buttons rendered after the Edit button when expanded. */
	trailingActions?: ReactNode;
}

/**
 * Collapsible command card with inline prompt editor, shared between
 * AICommandsPanel and SpecCommandsPanel.
 */
export function CommandAccordionCard({
	theme,
	command,
	commandLabel,
	descriptionLabel,
	prompt,
	badges,
	isExpanded,
	onToggleExpand,
	isEditing,
	editPrompt,
	onEditPromptChange,
	editFields,
	promptSizeKey,
	onStartEdit,
	onSaveEdit,
	onCancelEdit,
	editTitle = 'Edit prompt',
	leadingActions,
	trailingActions,
}: CommandAccordionCardProps) {
	return (
		<div
			className="rounded-lg border overflow-hidden"
			style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
		>
			{isEditing ? (
				<div className="p-3 space-y-3">
					<div className="flex items-center justify-between">
						<span className="font-mono font-bold text-sm" style={{ color: theme.colors.accent }}>
							{command}
						</span>
						<div className="flex items-center gap-1">
							<button
								onClick={onCancelEdit}
								className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textMain,
									border: `1px solid ${theme.colors.border}`,
								}}
							>
								<X className="w-3 h-3" />
								Cancel
							</button>
							<button
								onClick={onSaveEdit}
								className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all"
								style={{
									backgroundColor: theme.colors.success,
									color: getStatusForeground(theme.colors, 'success'),
								}}
							>
								<Save className="w-3 h-3" />
								Save
							</button>
						</div>
					</div>
					{editFields}
					<TemplatePromptTextarea
						theme={theme}
						value={editPrompt}
						onChange={onEditPromptChange}
						sizeKey={promptSizeKey}
						rows={15}
						minHeight={300}
						monospace
					/>
				</div>
			) : (
				<>
					<button
						onClick={onToggleExpand}
						className="w-full px-3 py-2.5 flex phone:flex-wrap items-center justify-between gap-x-2 hover:bg-white/5 transition-colors"
					>
						<div className="flex items-center gap-2 shrink-0 max-w-full">
							{isExpanded ? (
								<ChevronDown
									className="w-3.5 h-3.5 shrink-0"
									style={{ color: theme.colors.textDim }}
								/>
							) : (
								<ChevronRight
									className="w-3.5 h-3.5 shrink-0"
									style={{ color: theme.colors.textDim }}
								/>
							)}
							<span
								className="font-mono font-bold text-sm truncate"
								style={{ color: theme.colors.accent }}
							>
								{commandLabel ?? command}
							</span>
							{badges}
						</div>
						<span
							className="text-xs text-left truncate min-w-0 max-w-[300px] phone:pl-5"
							style={{ color: theme.colors.textDim }}
						>
							{descriptionLabel}
						</span>
					</button>
					{isExpanded && (
						<div className="px-3 pb-3 pt-1 border-t" style={{ borderColor: theme.colors.border }}>
							<div className="flex items-center justify-end gap-1 mb-2">
								{leadingActions}
								<button
									onClick={onStartEdit}
									className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all hover:bg-white/10"
									style={{ color: theme.colors.textDim }}
									title={editTitle}
								>
									<Edit2 className="w-3 h-3" />
									Edit
								</button>
								{trailingActions}
							</div>
							<div
								className="text-xs p-2 rounded font-mono overflow-y-auto max-h-48 scrollbar-thin whitespace-pre-wrap"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textMain,
								}}
							>
								{prompt.length > 500 ? prompt.substring(0, 500) + '...' : prompt}
							</div>
						</div>
					)}
				</>
			)}
		</div>
	);
}

export default CommandAccordionCard;
