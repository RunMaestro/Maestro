import { useState } from 'react';
import { AppWindow, Check, Pencil, Plus } from 'lucide-react';
import type { Theme } from '../../types';
import { isImeComposing } from '../../utils/ime';
import { contextMenuIconStyle } from '../ui/ContextMenuHeader';
import type { WindowMoveTarget } from '../../utils/windowTargets';

interface WindowTargetRowsProps {
	theme: Theme;
	windowTargets?: WindowMoveTarget[];
	onMoveToNewWindow?: () => void;
	onMoveToWindow?: (windowId: string) => void;
	/** Rename a window; an empty string goes back to the generic label. */
	onRenameWindow?: (windowId: string, name: string) => void;
	/** The row being renamed. Held by the menu, whose flyout must stay open meanwhile. */
	renamingWindowId: string | null;
	onRenamingChange: (windowId: string | null) => void;
	onDismiss: () => void;
}

/** The Move to Window flyout's rows: a new window, then every open one. */
export function WindowTargetRows({
	theme,
	windowTargets,
	onMoveToNewWindow,
	onMoveToWindow,
	onRenameWindow,
	renamingWindowId,
	onRenamingChange,
	onDismiss,
}: WindowTargetRowsProps) {
	const [renameValue, setRenameValue] = useState('');

	// Seed the input with the custom name, or empty so the generic label shows
	// as the placeholder.
	const beginRenameWindow = (windowId: string, currentName?: string) => {
		setRenameValue(currentName ?? '');
		onRenamingChange(windowId);
	};
	// Commit and dismiss the whole menu (the new label shows on next open, in the
	// OS title, and in any other window via the name-changed broadcast).
	const commitRenameWindow = () => {
		if (!renamingWindowId) return;
		const id = renamingWindowId;
		onRenamingChange(null);
		onRenameWindow?.(id, renameValue.trim());
		onDismiss();
	};

	return (
		<>
			<button
				type="button"
				onClick={() => {
					onMoveToNewWindow?.();
					onDismiss();
				}}
				className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
				style={{ color: theme.colors.textMain }}
			>
				<Plus className="w-3.5 h-3.5" style={contextMenuIconStyle(theme)} />
				New Window
			</button>

			<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />

			{windowTargets?.map((target) =>
				renamingWindowId === target.windowId ? (
					// Inline rename: an input replaces the row. Enter/blur commit,
					// Escape cancels. stopPropagation on keys so the parent menu's
					// Escape-to-close and the flyout's key nav don't fire.
					<div key={target.windowId} className="flex items-center gap-1 px-2 py-1">
						<AppWindow className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
						<input
							type="text"
							autoFocus
							value={renameValue}
							placeholder={target.label}
							onChange={(e) => setRenameValue(e.target.value)}
							onKeyDown={(e) => {
								e.stopPropagation();
								if (e.key === 'Enter' && !isImeComposing(e)) {
									e.preventDefault();
									commitRenameWindow();
								} else if (e.key === 'Escape' && !isImeComposing(e)) {
									e.preventDefault();
									onRenamingChange(null);
								}
							}}
							onBlur={commitRenameWindow}
							className="flex-1 min-w-0 bg-transparent border rounded px-1.5 py-0.5 text-xs outline-none"
							style={{
								color: theme.colors.textMain,
								borderColor: theme.colors.accent,
							}}
						/>
						<button
							type="button"
							onMouseDown={(e) => {
								// mouseDown (before the input's blur) so the click lands.
								e.preventDefault();
								commitRenameWindow();
							}}
							className="shrink-0 p-0.5 rounded hover:bg-white/10"
							title="Save window name"
							style={{ color: theme.colors.textMain }}
						>
							<Check className="w-3.5 h-3.5" />
						</button>
					</div>
				) : (
					<div
						key={target.windowId}
						className={`w-full flex items-center hover:bg-white/5 transition-colors ${target.isCurrentOwner ? 'opacity-50' : ''}`}
					>
						<button
							type="button"
							onClick={() => {
								if (target.isCurrentOwner) return;
								onMoveToWindow?.(target.windowId);
								onDismiss();
							}}
							className="flex-1 min-w-0 text-left pl-3 pr-1 py-1.5 text-xs flex items-center gap-2"
							style={{ color: theme.colors.textMain }}
							disabled={target.isCurrentOwner}
						>
							<AppWindow className="w-3.5 h-3.5 shrink-0" style={contextMenuIconStyle(theme)} />
							<span className="truncate">{target.label}</span>
							{target.isCurrentOwner && (
								<span className="text-2xs opacity-50 shrink-0">(current)</span>
							)}
						</button>
						{/* Rename affordance - secondary windows only; the primary keeps
						    the stable "Main Window" label. */}
						{onRenameWindow && !target.isMain && (
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									beginRenameWindow(target.windowId, target.customName);
								}}
								className="shrink-0 p-1 mr-1.5 rounded hover:bg-white/10 opacity-60 hover:opacity-100"
								title="Rename window"
								style={{ color: theme.colors.textDim }}
							>
								<Pencil className="w-3 h-3" />
							</button>
						)}
					</div>
				)
			)}
		</>
	);
}
