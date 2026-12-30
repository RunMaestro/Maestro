/**
 * AchievementShareButton
 *
 * The compact share affordance for the achievement card: a Share2 icon (or a
 * labeled toolbar button) that opens a Copy to Clipboard / Save as Image
 * popover. Used where there is no room for the framed preview: the Usage
 * Dashboard header and the Playground's standard card. About Maestro shows
 * the card in full instead (`AchievementSharePreviewModal`).
 *
 * The drawing is NOT here: `useAchievementShareImage()` binds the one shared
 * rendering (`renderAchievementShareImage()`), and the copy / save actions are
 * `copyAchievementShareImage()` / `saveAchievementShareImage()`.
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import { Share2, Copy, Download, Check } from 'lucide-react';
import type { Theme, AutoRunStats, MaestroUsageStats, LeaderboardRegistration } from '../types';
import { useClickOutside } from '../hooks/ui/useClickOutside';
import { useCopiedFeedback } from '../hooks/ui/useCopiedFeedback';
import { useAchievementShareImage } from '../hooks/ui/useAchievementShareImage';
import { elevatedSurfaceStyle } from '../utils/elevatedSurface';
import {
	achievementShareFileName,
	type AchievementShareGlobalStats,
} from '../utils/achievementShareImage';
import {
	copyAchievementShareImage,
	reportShareImageFailure,
	saveAchievementShareImage,
} from '../services/achievementShare';

export interface AchievementShareButtonProps {
	theme: Theme;
	autoRunStats: AutoRunStats;
	globalStats?: AchievementShareGlobalStats | null;
	usageStats?: MaestroUsageStats | null;
	handsOnTimeMs?: number;
	leaderboardRegistration?: LeaderboardRegistration | null;
	/**
	 * Visual variant. `default` matches the inline-card placement (small
	 * subdued icon button). `header` makes the button match the surrounding
	 * action buttons (Export, etc.) on a modal toolbar: slightly larger
	 * hit area, accent tint background.
	 */
	variant?: 'default' | 'header';
	/** Optional title override for the button's tooltip. */
	title?: string;
}

/** How long "Copied!" stays before the popover closes itself. */
const COPIED_CLOSE_MS = 1000;

export function AchievementShareButton({
	theme,
	autoRunStats,
	globalStats,
	usageStats,
	handsOnTimeMs,
	leaderboardRegistration,
	variant = 'default',
	title = 'Share achievements',
}: AchievementShareButtonProps) {
	const [shareMenuOpen, setShareMenuOpen] = useState(false);
	const [busyAction, setBusyAction] = useState<'copy' | 'save' | null>(null);
	const { copied: copySuccess, runCopy } = useCopiedFeedback(2000);
	const shareMenuRef = useRef<HTMLDivElement>(null);
	const { generate, prewarm } = useAchievementShareImage({
		autoRunStats,
		globalStats,
		usageStats,
		handsOnTimeMs,
		leaderboardRegistration,
	});

	const closeShareMenu = useCallback(() => {
		setShareMenuOpen(false);
	}, []);

	// mousedown, not click: the Usage Dashboard stops click propagation at its
	// dialog, so a document click listener never hears clicks inside the modal
	// and the menu could not be dismissed there.
	useClickOutside(shareMenuRef, closeShareMenu, shareMenuOpen);

	// Start the fetches when the menu opens: the user is about to ask for the image.
	useEffect(() => {
		if (shareMenuOpen) prewarm();
	}, [shareMenuOpen, prewarm]);

	const copyToClipboard = useCallback(async (): Promise<boolean> => {
		setBusyAction('copy');
		try {
			const dataUrl = await generate();
			return await runCopy(() => copyAchievementShareImage(dataUrl));
		} catch (error) {
			reportShareImageFailure(error, 'copy');
			return false;
		} finally {
			setBusyAction(null);
		}
	}, [generate, runCopy]);

	const saveImage = useCallback(async () => {
		setBusyAction('save');
		try {
			const dataUrl = await generate();
			const outcome = await saveAchievementShareImage(
				dataUrl,
				achievementShareFileName(autoRunStats)
			);
			if (outcome !== 'failed') setShareMenuOpen(false);
		} catch (error) {
			reportShareImageFailure(error, 'save');
		} finally {
			setBusyAction(null);
		}
	}, [generate, autoRunStats]);

	// Header variant matches the visual weight of sibling toolbar buttons
	// (Export, Close); default variant keeps the in-card subdued look.
	const buttonClass =
		variant === 'header'
			? 'flex items-center gap-1.5 px-3 py-1.5 rounded text-sm row-hover transition-colors'
			: 'p-1.5 rounded-md transition-colors hover:bg-white/10';
	const buttonStyle: React.CSSProperties =
		variant === 'header'
			? {
					color: theme.colors.textMain,
					backgroundColor: `${theme.colors.accent}15`,
				}
			: { color: theme.colors.textDim };

	return (
		<div className="relative shrink-0" ref={shareMenuRef}>
			<button
				onClick={() => setShareMenuOpen(!shareMenuOpen)}
				className={buttonClass}
				style={buttonStyle}
				onMouseEnter={
					variant === 'header'
						? (e) => (e.currentTarget.style.backgroundColor = `${theme.colors.accent}25`)
						: undefined
				}
				onMouseLeave={
					variant === 'header'
						? (e) => (e.currentTarget.style.backgroundColor = `${theme.colors.accent}15`)
						: undefined
				}
				title={title}
				data-testid="achievement-share-button"
			>
				<Share2 className="w-4 h-4" />
				{variant === 'header' && <span>Share</span>}
			</button>

			{shareMenuOpen && (
				<div
					className="absolute right-0 top-full mt-1 p-1.5 rounded-lg z-50"
					style={{
						...elevatedSurfaceStyle(theme),
					}}
				>
					<button
						onClick={async () => {
							if (await copyToClipboard()) {
								setTimeout(() => setShareMenuOpen(false), COPIED_CLOSE_MS);
							}
						}}
						disabled={busyAction !== null}
						className="w-full flex items-center gap-2 px-3 py-2 rounded text-sm whitespace-nowrap hover:bg-white/10 transition-colors disabled:opacity-60"
					>
						{copySuccess ? (
							<Check className="w-4 h-4 shrink-0" style={{ color: theme.colors.success }} />
						) : (
							<Copy
								className={`w-4 h-4 shrink-0 ${busyAction === 'copy' ? 'animate-pulse' : ''}`}
								style={{ color: theme.colors.textDim }}
							/>
						)}
						<span style={{ color: theme.colors.textMain }}>
							{busyAction === 'copy'
								? 'Generating...'
								: copySuccess
									? 'Copied!'
									: 'Copy to Clipboard'}
						</span>
					</button>
					<button
						onClick={() => void saveImage()}
						disabled={busyAction !== null}
						className="w-full flex items-center gap-2 px-3 py-2 rounded text-sm whitespace-nowrap hover:bg-white/10 transition-colors disabled:opacity-60"
					>
						<Download
							className={`w-4 h-4 shrink-0 ${busyAction === 'save' ? 'animate-pulse' : ''}`}
							style={{ color: theme.colors.textDim }}
						/>
						<span style={{ color: theme.colors.textMain }}>
							{busyAction === 'save' ? 'Generating...' : 'Save as Image'}
						</span>
					</button>
				</div>
			)}
		</div>
	);
}

export default AchievementShareButton;
