/**
 * AchievementSharePreviewModal - "Share Your Card" from About Maestro.
 *
 * The share card shown whole in the gilt frame, fitted to the window (no crop,
 * no scroll), with Copy to Clipboard and Save as Image under it. The image on
 * screen IS the PNG those two hand out: it is drawn once when the preview
 * opens, and both buttons use that same data URL.
 *
 * A fanfare surface, so the theatre frame belongs here. Escape and the X go
 * back to About, which opened it.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, RotateCcw, Share2 } from 'lucide-react';
import type { Theme } from '../../types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { TheatreModal } from '../ui/TheatreModal';
import { TheatreButton } from '../ui/TheatreButton';
import { SkeletonBox } from '../ui/SkeletonBox';
import { THEATRE_COLORS } from '../../utils/theatrePalette';
import { achievementShareFileName } from '../../utils/achievementShareImage';
import { useCopiedFeedback } from '../../hooks/ui/useCopiedFeedback';
import {
	useAchievementShareImage,
	type UseAchievementShareImageOptions,
} from '../../hooks/ui/useAchievementShareImage';
import {
	copyAchievementShareImage,
	reportShareImageFailure,
	saveAchievementShareImage,
} from '../../services/achievementShare';

/** The card's CSS width (the PNG is drawn at 3x). */
const CARD_WIDTH = 600;
/** The card plus the stage's padding on each side. */
const PREVIEW_WIDTH = CARD_WIDTH + 40;

interface AchievementSharePreviewModalProps extends UseAchievementShareImageOptions {
	theme: Theme;
	onClose: () => void;
}

type Draw = { state: 'drawing' } | { state: 'ready'; dataUrl: string } | { state: 'failed' };

export function AchievementSharePreviewModal({
	theme,
	onClose,
	...cardData
}: AchievementSharePreviewModalProps) {
	const { generate } = useAchievementShareImage(cardData);
	const [draw, setDraw] = useState<Draw>({ state: 'drawing' });
	const [attempt, setAttempt] = useState(0);
	const [busy, setBusy] = useState<'copy' | 'save' | null>(null);
	const { copied, runCopy } = useCopiedFeedback(2000);

	// Drawn once per open (and per retry), not on every prop change: an Auto Run
	// ticking in the background must not swap the image out from under a copy.
	const generateRef = useRef(generate);
	generateRef.current = generate;
	useEffect(() => {
		let live = true;
		setDraw({ state: 'drawing' });
		generateRef.current().then(
			(dataUrl) => {
				if (live) setDraw({ state: 'ready', dataUrl });
			},
			(error: unknown) => {
				if (!live) return;
				reportShareImageFailure(error, 'preview');
				setDraw({ state: 'failed' });
			}
		);
		return () => {
			live = false;
		};
	}, [attempt]);

	const dataUrl = draw.state === 'ready' ? draw.dataUrl : null;

	const handleCopy = useCallback(async () => {
		if (!dataUrl) return;
		setBusy('copy');
		try {
			await runCopy(() => copyAchievementShareImage(dataUrl));
		} finally {
			setBusy(null);
		}
	}, [dataUrl, runCopy]);

	const handleSave = useCallback(async () => {
		if (!dataUrl) return;
		setBusy('save');
		try {
			await saveAchievementShareImage(dataUrl, achievementShareFileName(cardData.autoRunStats));
		} finally {
			setBusy(null);
		}
	}, [dataUrl, cardData.autoRunStats]);

	return (
		<TheatreModal
			theme={theme}
			title="Share Your Card"
			priority={MODAL_PRIORITIES.ACHIEVEMENT_SHARE_PREVIEW}
			onClose={onClose}
			width={PREVIEW_WIDTH}
			barLeading={
				<Share2
					className="w-4 h-4 ml-1"
					style={{ color: THEATRE_COLORS.goldBright }}
					aria-hidden="true"
				/>
			}
			resizeKey="achievement-share-preview"
			minSize={{ width: 360, height: 360 }}
			cardClassName="select-none"
			contentClassName="flex flex-col flex-1 min-h-0 gap-4 p-5"
		>
			{/* The stage takes what the frame leaves; the image fits inside it whole. */}
			<div
				className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3"
				data-testid="achievement-share-preview-stage"
			>
				{draw.state === 'ready' && (
					<img
						src={draw.dataUrl}
						alt="Your Maestro achievement card"
						className="block w-auto h-auto"
						style={{ maxWidth: `min(${CARD_WIDTH}px, 100%)`, maxHeight: '100%' }}
						draggable={false}
						data-no-image-menu
						data-testid="achievement-share-preview-image"
					/>
				)}
				{draw.state === 'drawing' && (
					<>
						<SkeletonBox
							theme={theme}
							className="rounded-[20px]"
							style={{ width: CARD_WIDTH, maxWidth: '100%', aspectRatio: '600 / 560' }}
						/>
						<span className="text-xs" style={{ color: theme.colors.textDim }}>
							Drawing your card...
						</span>
					</>
				)}
				{draw.state === 'failed' && (
					<>
						<span className="text-sm" style={{ color: theme.colors.error }}>
							Maestro could not draw your card.
						</span>
						<TheatreButton
							tone="velvet"
							className="px-4"
							onClick={() => setAttempt((n) => n + 1)}
							data-testid="achievement-share-preview-retry"
						>
							<RotateCcw className="w-4 h-4" />
							Try Again
						</TheatreButton>
					</>
				)}
			</div>

			<div className="grid grid-cols-2 gap-2.5 shrink-0">
				<TheatreButton
					tone="velvet"
					onClick={() => void handleCopy()}
					disabled={!dataUrl || busy !== null}
					data-testid="achievement-share-copy"
				>
					{copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
					{copied ? 'Copied!' : 'Copy to Clipboard'}
				</TheatreButton>
				<TheatreButton
					tone="gold"
					onClick={() => void handleSave()}
					disabled={!dataUrl || busy !== null}
					data-testid="achievement-share-save"
				>
					<Download className="w-4 h-4" />
					{busy === 'save' ? 'Saving...' : 'Save as Image'}
				</TheatreButton>
			</div>
		</TheatreModal>
	);
}
