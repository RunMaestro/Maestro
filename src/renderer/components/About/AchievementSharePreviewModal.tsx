/**
 * AchievementSharePreviewModal - "Share Your Card" from About Maestro.
 *
 * The share card shown whole, fitted to the window (no crop, no scroll), with
 * dots under it to pick the painting it is drawn on, then Copy to Clipboard
 * and Save as Image. The image on screen IS the PNG those two hand out, gilt
 * frame included: the frame is drawn into the card, not hung on this modal,
 * so what the user sees is exactly what they share.
 *
 * Each painting is drawn once per open, on first view, and kept: flipping back
 * is instant, and an Auto Run ticking in the background never swaps the image
 * out from under a copy. The painting chosen here is remembered and used by
 * every other surface that draws the card (and the CLI without
 * `--background`). Escape and the X go back to About, which opened it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Download, RotateCcw, Share2 } from 'lucide-react';
import type { Theme } from '../../types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { Modal } from '../ui/Modal';
import { TheatreButton } from '../ui/TheatreButton';
import { SkeletonBox } from '../ui/SkeletonBox';
import { THEATRE_COLORS } from '../../utils/theatrePalette';
import { viewportModalSize } from '../../utils/modalSizing';
import { isTextEntryTarget } from '../../utils/messageScrollNavigation';
import {
	ACHIEVEMENT_SHARE_BACKGROUND_STORAGE_KEY,
	achievementShareFileName,
	achievementShareImageSize,
} from '../../utils/achievementShareImage';
import {
	ACHIEVEMENT_CARD_BACKGROUNDS,
	ACHIEVEMENT_CARD_BACKGROUND_IDS,
	DEFAULT_ACHIEVEMENT_CARD_BACKGROUND,
	type AchievementCardBackgroundId,
} from '../../../shared/achievementCardBackgrounds';
import { useCopiedFeedback } from '../../hooks/ui/useCopiedFeedback';
import { usePersistedChoice } from '../../hooks/ui/usePersistedChoice';
import { useIsTopLayer } from '../../hooks/ui/useIsTopLayer';
import { useEventListener } from '../../hooks/utils/useEventListener';
import {
	useAchievementShareImage,
	type UseAchievementShareImageOptions,
} from '../../hooks/ui/useAchievementShareImage';
import {
	copyAchievementShareImage,
	reportShareImageFailure,
	saveAchievementShareImage,
} from '../../services/achievementShare';

/** The framed card's CSS size without social handles (the PNG is drawn at 3x). */
const CARD_SIZE = achievementShareImageSize(false);
/** The card plus the content's padding on each side. */
const PREVIEW_WIDTH = CARD_SIZE.width + 40;

interface AchievementSharePreviewModalProps extends UseAchievementShareImageOptions {
	theme: Theme;
	onClose: () => void;
}

type Draw = { state: 'drawing' } | { state: 'ready'; dataUrl: string } | { state: 'failed' };

/** The painting `step` places along the list from `current`, wrapping round. */
function stepBackground(
	current: AchievementCardBackgroundId,
	step: number
): AchievementCardBackgroundId {
	const ids = ACHIEVEMENT_CARD_BACKGROUND_IDS;
	const index = ids.indexOf(current);
	return ids[(index + step + ids.length) % ids.length];
}

export function AchievementSharePreviewModal({
	theme,
	onClose,
	...cardData
}: AchievementSharePreviewModalProps) {
	const { generate } = useAchievementShareImage(cardData);
	const { value: background, setValue: setBackground } = usePersistedChoice(
		ACHIEVEMENT_SHARE_BACKGROUND_STORAGE_KEY,
		ACHIEVEMENT_CARD_BACKGROUND_IDS,
		DEFAULT_ACHIEVEMENT_CARD_BACKGROUND
	);
	const [draws, setDraws] = useState<Partial<Record<AchievementCardBackgroundId, Draw>>>({});
	const [attempt, setAttempt] = useState(0);
	const [busy, setBusy] = useState<'copy' | 'save' | null>(null);
	const { copied, runCopy } = useCopiedFeedback(2000);
	const defaultSize = useMemo(
		() => ({ width: PREVIEW_WIDTH, height: viewportModalSize({ height: 0.92 }).height }),
		[]
	);

	const generateRef = useRef(generate);
	generateRef.current = generate;
	const drawsRef = useRef(draws);
	drawsRef.current = draws;
	// Read synchronously, so a draw already running is never started twice.
	const inFlightRef = useRef(new Set<AchievementCardBackgroundId>());
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// A draw is not cancelled by flipping to another painting: it finishes and
	// is kept, so flipping back shows it at once.
	useEffect(() => {
		if (drawsRef.current[background]?.state === 'ready') return;
		if (inFlightRef.current.has(background)) return;
		inFlightRef.current.add(background);
		const settle = (next: Draw) => {
			inFlightRef.current.delete(background);
			if (mountedRef.current) setDraws((current) => ({ ...current, [background]: next }));
		};
		setDraws((current) => ({ ...current, [background]: { state: 'drawing' } }));
		generateRef.current(background).then(
			(dataUrl) => settle({ state: 'ready', dataUrl }),
			(error: unknown) => {
				reportShareImageFailure(error, 'preview');
				settle({ state: 'failed' });
			}
		);
	}, [background, attempt]);

	const draw: Draw = draws[background] ?? { state: 'drawing' };
	const dataUrl = draw.state === 'ready' ? draw.dataUrl : null;

	// Capture phase: Modal stops every keydown that starts inside it from
	// bubbling, and focus sits inside it from the moment it opens (the dialog,
	// a dot, Copy, Save), so a bubbling window listener would never hear the
	// arrows. The top-layer gate keeps them off while a layer sits on top.
	const isTopLayer = useIsTopLayer(MODAL_PRIORITIES.ACHIEVEMENT_SHARE_PREVIEW);
	useEventListener(
		'keydown',
		(event) => {
			const key = event as KeyboardEvent;
			if (key.key !== 'ArrowLeft' && key.key !== 'ArrowRight') return;
			if (key.metaKey || key.ctrlKey || key.altKey || key.shiftKey) return;
			if (isTextEntryTarget(key.target)) return;
			key.preventDefault();
			setBackground(stepBackground(background, key.key === 'ArrowRight' ? 1 : -1));
		},
		{ enabled: isTopLayer, capture: true }
	);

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

	const backgroundIndex = ACHIEVEMENT_CARD_BACKGROUND_IDS.indexOf(background);

	return (
		<Modal
			theme={theme}
			title="Share Your Card"
			priority={MODAL_PRIORITIES.ACHIEVEMENT_SHARE_PREVIEW}
			onClose={onClose}
			width={PREVIEW_WIDTH}
			headerIcon={<Share2 className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			resizeKey="achievement-share-card"
			defaultSize={defaultSize}
			fitContentHeight
			minSize={{ width: 360, height: 360 }}
			cardClassName="select-none"
			contentClassName="flex flex-col flex-1 min-h-0 gap-3 p-5"
		>
			{/* The stage takes what the modal leaves; the framed card fits inside it whole. */}
			<div
				className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3"
				data-testid="achievement-share-preview-stage"
			>
				{draw.state === 'ready' && (
					<img
						src={draw.dataUrl}
						alt={`Your Maestro achievement card, on ${ACHIEVEMENT_CARD_BACKGROUNDS[backgroundIndex].label}`}
						className="block w-auto h-auto"
						style={{ maxWidth: `min(${CARD_SIZE.width}px, 100%)`, maxHeight: '100%' }}
						draggable={false}
						data-no-image-menu
						data-testid="achievement-share-preview-image"
					/>
				)}
				{draw.state === 'drawing' && (
					<>
						<SkeletonBox
							theme={theme}
							style={{
								width: CARD_SIZE.width,
								maxWidth: '100%',
								aspectRatio: `${CARD_SIZE.width} / ${CARD_SIZE.height}`,
							}}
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

			<div className="flex flex-col items-center gap-1.5 shrink-0">
				<div
					className="flex items-center justify-center gap-2"
					role="group"
					aria-label="Card background"
					data-testid="achievement-share-backgrounds"
				>
					{ACHIEVEMENT_CARD_BACKGROUNDS.map((option, index) => {
						const selected = option.id === background;
						return (
							<button
								key={option.id}
								type="button"
								onClick={() => setBackground(option.id)}
								aria-label={`${option.label} (${index + 1} of ${ACHIEVEMENT_CARD_BACKGROUNDS.length})`}
								aria-pressed={selected}
								title={option.label}
								className="w-2.5 h-2.5 rounded-full transition-transform hover:scale-125 focus-visible:outline-none focus-visible:ring-2"
								style={{
									backgroundColor: selected ? THEATRE_COLORS.goldBright : 'transparent',
									border: `1.5px solid ${selected ? THEATRE_COLORS.goldBright : theme.colors.textDim}`,
								}}
								data-testid={`achievement-share-background-${option.id}`}
							/>
						);
					})}
				</div>
				<span
					className="text-xs"
					style={{ color: theme.colors.textDim }}
					data-testid="achievement-share-background-label"
				>
					{ACHIEVEMENT_CARD_BACKGROUNDS[backgroundIndex].label}
				</span>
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
		</Modal>
	);
}
