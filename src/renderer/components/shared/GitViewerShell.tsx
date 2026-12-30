import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
import type { Theme } from '../../types';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useResizableModal } from '../../hooks/ui/useResizableModal';
import type { ModalResizeKey } from '../../utils/modalSizing';
import { ResizeHandles } from '../ui/ResizeHandles';
import { ModalSubtitle } from '../ui/Modal';

export interface GitViewerShellProps {
	theme: Theme;
	title: string;
	subtitle?: ReactNode;
	headerIcon?: ReactNode;
	/** Additional metadata pills/counters rendered after the subtitle (e.g. cwd, file/commit count). */
	headerMeta?: ReactNode;
	/** Optional center header slot (e.g. FilterInput in GitLogViewer). */
	headerCenter?: ReactNode;
	/** Optional action controls rendered before the Close button. */
	headerActions?: ReactNode;
	headerClassName?: string;
	closeAriaLabel?: string;
	/** Show a compact `×` label on narrow viewports (used by GitDiffViewer and Studio docking CSS). */
	compactCloseOnMobile?: boolean;
	onClose: () => void;
	/** Optional Escape override (defaults to `onClose`). */
	onEscape?: () => void;
	priority: number;
	ariaLabel: string;
	resizeKey: ModalResizeKey;
	dialogRef?: RefObject<HTMLDivElement>;
	children: ReactNode;
	footer?: ReactNode;
	footerClassName?: string;
	/** Adds `data-diff-footer` to the footer bar for Studio CSS targeting. */
	footerDataDiff?: boolean;
}

/**
 * Shared resizable full-size viewer modal chrome for GitDiffViewer and
 * GitLogViewer: overlay, modal layer registration, persisted resize handles,
 * focus on mount, header bar, and optional footer bar.
 *
 * Keeps the card as a direct child of `.modal-overlay` with
 * `data-modal-resize-key` and direct child sections so Studio's docked diff
 * pane CSS rules match unmodified.
 */
export function GitViewerShell({
	theme,
	title,
	subtitle,
	headerIcon,
	headerMeta,
	headerCenter,
	headerActions,
	headerClassName = 'gap-3 px-6 py-4',
	closeAriaLabel,
	compactCloseOnMobile = false,
	onClose,
	onEscape,
	priority,
	ariaLabel,
	resizeKey,
	dialogRef,
	children,
	footer,
	footerClassName = '',
	footerDataDiff = false,
}: GitViewerShellProps) {
	const fallbackDialogRef = useRef<HTMLDivElement>(null);
	const resolvedDialogRef = dialogRef ?? fallbackDialogRef;
	const escapeRef = useRef(onEscape ?? onClose);
	escapeRef.current = onEscape ?? onClose;

	useModalLayer(priority, ariaLabel, () => escapeRef.current(), {
		focusTrap: 'lenient',
	});

	const resizableModal = useResizableModal({
		resizeKey,
		defaultSize: { width: 1200, height: 760 },
		minSize: { width: 720, height: 480 },
		externalRef: resolvedDialogRef,
	});

	useEffect(() => {
		resolvedDialogRef.current?.focus();
	}, [resolvedDialogRef]);

	return (
		<div
			className="fixed inset-0 z-[9999] flex items-center justify-center modal-overlay"
			onClick={onClose}
		>
			<div
				ref={resolvedDialogRef}
				className="relative rounded-lg shadow-2xl flex flex-col overflow-hidden outline-none"
				style={{
					...resizableModal.style,
					backgroundColor: theme.colors.bgMain,
					border: `1px solid ${theme.colors.border}`,
				}}
				data-modal-resize-key={resizeKey}
				onClick={(e) => e.stopPropagation()}
				role="dialog"
				aria-modal="true"
				aria-label={ariaLabel}
				tabIndex={-1}
			>
				<ResizeHandles
					onResizeStart={resizableModal.onResizeStart}
					accentColor={theme.colors.accent}
					onResetSize={resizableModal.onResetSize}
					canReset={resizableModal.canReset}
				/>

				{/* Header */}
				<div
					className={`flex items-center justify-between border-b ${headerClassName}`}
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgSidebar }}
				>
					<div className="flex items-center gap-3 min-w-0 phone:flex-1">
						{headerIcon}
						<span
							className="text-lg font-semibold shrink-0"
							style={{ color: theme.colors.textMain }}
						>
							{title}
						</span>
						<ModalSubtitle theme={theme} subtitle={subtitle} />
						{headerMeta}
					</div>
					{headerCenter}
					<div className="flex items-center gap-2 shrink-0">
						{headerActions}
						<button
							onClick={onClose}
							className="px-3 phone:px-1.5 py-1 rounded text-sm whitespace-nowrap hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textDim }}
							aria-label={closeAriaLabel ?? 'Close (Esc)'}
						>
							{compactCloseOnMobile ? (
								<>
									<span className="hidden md:inline">Close (Esc)</span>
									<span className="md:hidden text-base leading-none">×</span>
								</>
							) : (
								<>
									<X className="w-4 h-4 hidden phone:block" />
									<span className="phone:hidden">Close (Esc)</span>
								</>
							)}
						</button>
					</div>
				</div>

				{children}

				{footer && (
					<div
						className={`flex items-center justify-between px-6 py-3 border-t text-xs ${footerClassName}`.trim()}
						data-diff-footer={footerDataDiff ? '' : undefined}
						style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgSidebar }}
					>
						{footer}
					</div>
				)}
			</div>
		</div>
	);
}

export default GitViewerShell;
