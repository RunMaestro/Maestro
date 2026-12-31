import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import {
	ACTIVE_ANNOUNCEMENT,
	ANNOUNCEMENT_DISMISS_LABEL,
	ANNOUNCEMENT_FOOTNOTE,
	type Announcement,
} from '../constants/oneTimeAnnouncement';
import { useLayerStack } from '../contexts/LayerStackContext';
import { useIsTopLayer } from '../hooks/ui/useIsTopLayer';
import { useOneTimeAnnouncement } from '../hooks/ui/useOneTimeAnnouncement';
import type { Theme } from '../types';
import { openInSystemBrowser } from '../utils/openUrl';
import { Modal, ModalFooter } from './ui/Modal';

interface OneTimeAnnouncementModalProps {
	theme: Theme;
	/** Defaults to the shipped entry. Tests pass their own. */
	announcement?: Announcement | null;
}

/**
 * Major news, shown once. With no active announcement the inner component never
 * mounts, so none of its hooks run. See `constants/oneTimeAnnouncement.ts`.
 */
export function OneTimeAnnouncementModal({
	theme,
	announcement = ACTIVE_ANNOUNCEMENT,
}: OneTimeAnnouncementModalProps) {
	return announcement ? <ActiveAnnouncement theme={theme} announcement={announcement} /> : null;
}

function ActiveAnnouncement({ theme, announcement }: { theme: Theme; announcement: Announcement }) {
	const { variant, dismiss } = useOneTimeAnnouncement(announcement);
	const { getLayers } = useLayerStack();
	const isTopLayer = useIsTopLayer(MODAL_PRIORITIES.ONE_TIME_ANNOUNCEMENT);
	if (!variant) return null;

	// Something urgent (an agent error, a permission prompt) can open while this
	// is up. Step aside until it closes instead of sharing the screen with it.
	const isCovered = getLayers().length > (isTopLayer ? 1 : 0);

	return (
		<Modal
			theme={theme}
			title={variant.title}
			priority={MODAL_PRIORITIES.ONE_TIME_ANNOUNCEMENT}
			onClose={dismiss}
			hidden={isCovered}
			width={500}
			contentClassName="p-6 overflow-y-auto flex-1 min-h-0 select-none"
			testId="one-time-announcement-modal"
			footer={
				<>
					<span
						className="mr-auto self-center text-xs whitespace-nowrap"
						style={{ color: theme.colors.textDim }}
					>
						{ANNOUNCEMENT_FOOTNOTE}
					</span>
					<ModalFooter
						theme={theme}
						onCancel={dismiss}
						onConfirm={() => {
							openInSystemBrowser(announcement.link);
							dismiss();
						}}
						cancelLabel={ANNOUNCEMENT_DISMISS_LABEL}
						confirmLabel={variant.action}
						confirmClassName="whitespace-nowrap"
					/>
				</>
			}
		>
			<p className="text-sm leading-relaxed" style={{ color: theme.colors.textMain }}>
				{variant.body}
			</p>
		</Modal>
	);
}
