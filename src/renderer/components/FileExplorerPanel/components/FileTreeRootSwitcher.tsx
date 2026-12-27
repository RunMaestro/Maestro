/**
 * The Files panel's directory switcher: the `⋯` beside the path, and the strip
 * that says which additional directory the panel is browsing.
 *
 * The menu lists the agent's working directory first (marked with a home icon
 * and "Working directory") and then every Additional Directory it can reach,
 * with Read / Write columns showing the agent's access to each. Picking one
 * only changes what the panel lists; the agent keeps running in its working
 * directory. When the agent has no Additional Directories the trigger is not
 * rendered at all.
 *
 * Rendered through a portal for the same reason as the git pill menu: see
 * `useAnchoredMenuPosition`.
 */

import { memo, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Folder, Home, MoreHorizontal } from 'lucide-react';
import type { Session, Theme } from '../../../types';
import {
	browsedAdditionalDirectory,
	describeDirectoryAccess,
	fileTreeRootOptions,
	isBrowsingAdditionalDirectory,
	resolveFileTreeRoot,
	type FileTreeRootOption,
} from '../../../../shared/fileTreeRoot';
import { isSameDirectory } from '../../../../shared/sameDirectory';
import { getBasename } from '../../../../shared/formatters';
import { useAnchoredMenuPosition } from '../../../hooks/ui/useAnchoredMenuPosition';
import { useClickOutside } from '../../../hooks/ui/useClickOutside';
import { useModalLayer } from '../../../hooks/ui/useModalLayer';
import { useFocusAfterRender } from '../../../hooks/utils/useFocusAfterRender';
import { useListNavigation } from '../../../hooks/keyboard/useListNavigation';
import { MODAL_PRIORITIES } from '../../../constants/modalPriorities';
import { useUIStore } from '../../../stores/uiStore';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import { StartTruncatedText } from '../../ui/StartTruncatedText';

/** Fixed width of the Read / Write columns, shared by the header and every row. */
const ACCESS_COLUMN_CLASS = 'w-9 flex justify-center shrink-0';

function directoryLabel(option: FileTreeRootOption): string {
	return getBasename(option.path) || option.path;
}

function AccessMark({ theme, granted, label }: { theme: Theme; granted: boolean; label: string }) {
	return (
		<span className={ACCESS_COLUMN_CLASS}>
			<span
				className="w-3.5 h-3.5 rounded-sm flex items-center justify-center"
				style={{
					border: `1px solid ${granted ? theme.colors.success : theme.colors.border}`,
					backgroundColor: granted ? `${theme.colors.success}26` : 'transparent',
				}}
				aria-label={`${label}: ${granted ? 'yes' : 'no'}`}
				role="img"
			>
				{granted && <Check className="w-2.5 h-2.5" style={{ color: theme.colors.success }} />}
			</span>
		</span>
	);
}

interface RootMenuProps {
	theme: Theme;
	options: FileTreeRootOption[];
	currentRoot: string;
	anchorRef: React.RefObject<HTMLElement | null>;
	onPick: (option: FileTreeRootOption) => void;
	onClose: () => void;
}

function RootMenu({ theme, options, currentRoot, anchorRef, onPick, onClose }: RootMenuProps) {
	const menuRef = useRef<HTMLDivElement>(null);
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef);

	useModalLayer(MODAL_PRIORITIES.FILE_TREE_ROOT_MENU, 'Files Directory Menu', onClose, {
		containerRef: menuRef,
	});
	useClickOutside([menuRef, anchorRef], onClose, true, { delay: true, eventType: 'click' });
	useFocusAfterRender(menuRef, true);

	const currentIndex = Math.max(
		0,
		options.findIndex((o) => isSameDirectory(o.path, currentRoot))
	);
	const { selectedIndex, setSelectedIndex, handleKeyDown } = useListNavigation({
		listLength: options.length,
		onSelect: (index) => onPick(options[index]),
		initialIndex: currentIndex,
		wrap: true,
	});

	return createPortal(
		<div
			ref={menuRef}
			tabIndex={-1}
			onKeyDown={handleKeyDown}
			className="fixed z-[100] rounded overflow-y-auto overflow-x-hidden overscroll-contain scrollbar-thin select-none outline-none py-1"
			style={{
				left,
				top,
				maxHeight,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
				width: '19rem',
			}}
			role="menu"
			aria-label="Browse directory"
			data-testid="file-tree-root-menu"
		>
			<div
				className="flex items-center gap-2 px-3 pt-1 pb-1.5 text-2xs font-bold uppercase tracking-wide"
				style={{ color: theme.colors.textDim }}
			>
				<span className="flex-1">Browse directory</span>
				<span className={ACCESS_COLUMN_CLASS}>Read</span>
				<span className={ACCESS_COLUMN_CLASS}>Write</span>
			</div>
			{options.map((option, index) => {
				const isCurrent = index === currentIndex;
				const isHighlighted = index === selectedIndex;
				const Icon = option.isWorkingDirectory ? Home : Folder;
				const access = describeDirectoryAccess(option);
				return (
					<div key={option.path}>
						<button
							type="button"
							role="menuitemradio"
							aria-checked={isCurrent}
							onMouseEnter={() => setSelectedIndex(index)}
							onClick={(e) => {
								e.stopPropagation();
								onPick(option);
							}}
							className="card-button w-[calc(100%-0.5rem)] mx-1 flex items-center gap-2 pl-2.5 pr-0 py-1.5 rounded text-left outline-none transition-colors"
							style={{
								backgroundColor: isCurrent
									? `${theme.colors.accent}26`
									: isHighlighted
										? `${theme.colors.textMain}12`
										: undefined,
								boxShadow: isCurrent ? `inset 3px 0 0 ${theme.colors.accent}` : undefined,
							}}
							title={`${option.path}${option.description ? `\n${option.description}` : ''}\nAgent access: ${access}`}
							data-testid={`file-tree-root-option-${index}`}
						>
							<Icon
								className="w-3.5 h-3.5 shrink-0"
								style={{ color: isCurrent ? theme.colors.accent : theme.colors.textDim }}
							/>
							<span className="flex-1 min-w-0">
								<span
									className="block truncate text-xs"
									style={{
										color: theme.colors.textMain,
										fontWeight: isCurrent ? 600 : 400,
									}}
								>
									{directoryLabel(option)}
								</span>
								{option.isWorkingDirectory ? (
									<span className="block text-2xs" style={{ color: theme.colors.accent }}>
										Working directory
									</span>
								) : (
									<StartTruncatedText
										className="block text-2xs"
										style={{ color: theme.colors.textDim }}
										title={null}
									>
										{option.path}
									</StartTruncatedText>
								)}
							</span>
							<AccessMark theme={theme} granted={option.read} label="Read" />
							<AccessMark theme={theme} granted={option.write} label="Write" />
						</button>
						{option.isWorkingDirectory && (
							<div className="mx-3 my-1 border-t" style={{ borderColor: theme.colors.border }} />
						)}
					</div>
				);
			})}
		</div>,
		document.body
	);
}

export interface FileTreeRootSwitcherProps {
	session: Session;
	theme: Theme;
	/** Point the panel at an Additional Directory, or `null` for the working directory. */
	onSelectRoot: (root: string | null) => void;
}

/** The `⋯` trigger and its menu. Renders nothing when there is nothing to switch to. */
export const FileTreeRootSwitcher = memo(function FileTreeRootSwitcher({
	session,
	theme,
	onSelectRoot,
}: FileTreeRootSwitcherProps) {
	const { cwd, projectRoot, fileTreeRoot, additionalDirectories } = session;
	const options = useMemo(
		() => fileTreeRootOptions({ cwd, projectRoot, additionalDirectories }),
		[cwd, projectRoot, additionalDirectories]
	);
	const rootFields = { cwd, projectRoot, fileTreeRoot, additionalDirectories };
	const currentRoot = resolveFileTreeRoot(rootFields);
	const browsing = isBrowsingAdditionalDirectory(rootFields);
	const [open, setOpen] = useState(false);
	const anchorRef = useRef<HTMLButtonElement>(null);
	// Collapsing the Right Bar keeps this panel mounted at zero width, so the
	// portaled menu would float on with nothing under it. Close it instead.
	const rightPanelOpen = useUIStore((s) => s.rightPanelOpen);
	if (open && !rightPanelOpen) setOpen(false);

	if (options.length === 0) return null;

	return (
		<>
			<button
				ref={anchorRef}
				type="button"
				className="flex-shrink-0 flex items-center justify-center w-5 h-4 rounded transition-opacity"
				style={{
					color: browsing ? theme.colors.accentForeground : theme.colors.accent,
					backgroundColor: browsing ? theme.colors.accent : `${theme.colors.accent}20`,
					border: `1px solid ${theme.colors.accent}${browsing ? '' : '60'}`,
				}}
				onClick={(e) => {
					e.stopPropagation();
					setOpen((v) => !v);
				}}
				aria-haspopup="menu"
				aria-expanded={open}
				title="Browse another directory this agent can access"
				data-testid="file-tree-root-trigger"
			>
				<MoreHorizontal className="w-3 h-3" />
			</button>
			{open && (
				<RootMenu
					theme={theme}
					options={options}
					currentRoot={currentRoot}
					anchorRef={anchorRef}
					onPick={(option) => {
						setOpen(false);
						onSelectRoot(option.isWorkingDirectory ? null : option.path);
					}}
					onClose={() => setOpen(false)}
				/>
			)}
		</>
	);
});

/**
 * The strip under the path while the panel browses an additional directory:
 * which access the agent has there, and one click back to the working
 * directory. Renders nothing on the working directory.
 */
export const FileTreeRootBanner = memo(function FileTreeRootBanner({
	session,
	theme,
	onSelectRoot,
}: FileTreeRootSwitcherProps) {
	const browsed = browsedAdditionalDirectory(session);
	if (!browsed) return null;
	return (
		<div
			className="mt-2 flex items-center gap-2 px-2 py-1 rounded text-2xs font-medium"
			style={{
				color: theme.colors.accent,
				backgroundColor: `${theme.colors.accent}14`,
				border: `1px solid ${theme.colors.accent}40`,
			}}
			data-testid="file-tree-root-banner"
		>
			<Folder className="w-3 h-3 shrink-0" />
			<span className="flex-1 min-w-0 truncate">
				Additional directory · {describeDirectoryAccess(browsed)}
			</span>
			<button
				type="button"
				onClick={() => onSelectRoot(null)}
				className="flex items-center gap-1 px-1.5 py-0.5 rounded shrink-0 transition-colors hover:bg-white/10"
				style={{ border: `1px solid ${theme.colors.accent}60` }}
				title="Show the working directory again"
				data-testid="file-tree-root-banner-main"
			>
				<Home className="w-3 h-3" />
				Main
			</button>
		</div>
	);
});
