/**
 * CatalogBrowserModal - Shared modal shell for catalog browsing surfaces
 * (Maestro Symphony, Playbook Exchange).
 *
 * Encapsulates:
 * - Portal-rendered resizable `<Modal>` frame (1200x760 default, 760x500 min)
 * - 3-level Escape cascade: close help popover -> exit detail view -> close modal
 * - Switching between the detail view and the header + optional tabs + content view
 */

import { useCallback, useRef, type ReactNode } from 'react';
import type { Theme } from '../../types';
import type { ModalResizeKey, ModalSize } from '../../utils/modalSizing';
import { Modal } from './Modal';

export interface CatalogBrowserModalProps {
	theme: Theme;
	isOpen: boolean;
	title: string;
	ariaLabelledBy?: string;
	priority: number;
	resizeKey: ModalResizeKey;
	defaultSize?: Partial<ModalSize>;
	minSize?: Partial<ModalSize>;
	onClose: () => void;
	/** Whether the header's help popover is currently open (consumed first on Escape). */
	showHelp?: boolean;
	onCloseHelp?: () => void;
	/** Whether a detail view is currently active (consumed second on Escape). */
	showDetailView?: boolean;
	onBackFromDetail?: () => void;
	/** Rendered in place of header + tabs + children while `showDetailView` is true. */
	detailView?: ReactNode;
	/** Header element (e.g. SymphonyHeader, MarketplaceHeader). */
	header: ReactNode;
	/** Optional tab bar rendered directly below the header. */
	tabs?: ReactNode;
	/** Main body content rendered below the header/tabs. */
	children: ReactNode;
	/** Optional sibling dialogs rendered outside the modal card. */
	overlays?: ReactNode;
}

const DEFAULT_SIZE: ModalSize = { width: 1200, height: 760 };
const DEFAULT_MIN_SIZE: ModalSize = { width: 760, height: 500 };

export function CatalogBrowserModal({
	theme,
	isOpen,
	title,
	ariaLabelledBy,
	priority,
	resizeKey,
	defaultSize = DEFAULT_SIZE,
	minSize = DEFAULT_MIN_SIZE,
	onClose,
	showHelp = false,
	onCloseHelp,
	showDetailView = false,
	onBackFromDetail,
	detailView,
	header,
	tabs,
	children,
	overlays,
}: CatalogBrowserModalProps) {
	const stateRef = useRef({ showHelp, onCloseHelp, showDetailView, onBackFromDetail, onClose });
	stateRef.current = { showHelp, onCloseHelp, showDetailView, onBackFromDetail, onClose };

	const handleEscape = useCallback(() => {
		const s = stateRef.current;
		if (s.showHelp && s.onCloseHelp) {
			s.onCloseHelp();
		} else if (s.showDetailView && s.onBackFromDetail) {
			s.onBackFromDetail();
		} else {
			s.onClose();
		}
	}, []);

	if (!isOpen) return null;

	return (
		<>
			<Modal
				theme={theme}
				title={title}
				ariaLabelledBy={ariaLabelledBy}
				priority={priority}
				onClose={onClose}
				onEscape={handleEscape}
				portal
				showHeader={false}
				surfaceColor="bgActivity"
				resizeKey={resizeKey}
				defaultSize={defaultSize}
				minSize={minSize}
				cardClassName="rounded-xl select-none outline-none"
				contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
			>
				{showDetailView && detailView ? (
					detailView
				) : (
					<>
						{header}
						{tabs}
						{children}
					</>
				)}
			</Modal>
			{overlays}
		</>
	);
}
