/**
 * The printed programme of a finished Auto Run, one run at a time.
 *
 * Opened only on request: "View programme" on the finished notice, the same
 * button on the run's History entry, or "Show last Auto Run programme" in the
 * command palette (and its hotkey). It never opens by itself.
 *
 * It is a view over the review queue (`autoRunReviewStore`): when several runs
 * finished, the strip at the top says "Auto Run 2 of 5" and steps through them
 * (the arrows, or Left / Right), Dismiss takes the run on screen out of the
 * queue and shows the next, and Dismiss all empties it. A run that finishes
 * while the modal is open joins the queue; the counter grows and the run on
 * screen stays. Escape and the X close the modal and keep the queue.
 *
 * Set as the playbill on runmaestro.ai: cream card stock, a mono kicker over
 * the title, a double rule, the running order with leader dots, then the
 * Programme Notes. The sheet is drawn in the DOM here and on a canvas by
 * `programmeImage.ts` ("Save as image"); both read the one `AutoRunProgramme`
 * model, so the saved image and the screen say the same thing.
 */

import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { X } from 'lucide-react';
import type { AutoRunProgramme } from '../../../shared/autoRunProgramme';
import {
	canStepReview,
	currentReview,
	reviewCounterText,
	reviewPosition,
} from '../../../shared/autoRunReviewQueue';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useIsTopLayer } from '../../hooks/ui/useIsTopLayer';
import { useEventListener } from '../../hooks/utils/useEventListener';
import {
	closeAutoRunReview,
	dismissAllAutoRunReviews,
	dismissAutoRunReview,
	finishProgrammeTasks,
	loadQueuedReview,
	saveAutoRunProgrammeImage,
	stepAutoRunReview,
} from '../../services/autoRunProgramme';
import { useAutoRunReviewStore } from '../../stores/autoRunReviewStore';
import type { Theme } from '../../types';
import { isTextEntryTarget } from '../../utils/messageScrollNavigation';
import { GhostIconButton } from '../ui/GhostIconButton';
import { Modal } from '../ui/Modal';
import { Pager } from '../ui/Pager';
import { TheatreButton } from '../ui/TheatreButton';
import {
	PROGRAMME_COLOPHON,
	PROGRAMME_COLORS as C,
	PROGRAMME_KICKER,
	PROGRAMME_MONO,
	PROGRAMME_NOTES_HEADING,
	PROGRAMME_SERIF,
	PROGRAMME_STAGE_ART,
	programmeFooter,
	programmeSubLine,
} from './programmeStyle';

export interface AutoRunProgrammeModalProps {
	theme: Theme;
}

/** Acts shown before the sheet scrolls: it fits a 1440x900 window up to here. */
const ACTS_BEFORE_SCROLL = 8;
const ACT_ROW_HEIGHT = 34;
/** Everything on the sheet but the act rows and the notes. */
const SHEET_CHROME_HEIGHT = 500;
/** Room the notes take, estimated before they render: a heading and a few lines per passage. */
const NOTES_HEADING_HEIGHT = 44;
const NOTE_PASSAGE_HEIGHT = 58;

function defaultHeight(programme: AutoRunProgramme | undefined): number {
	if (!programme) return 640;
	const rows = Math.min(Math.max(programme.acts.length, 1), ACTS_BEFORE_SCROLL);
	const notes =
		programme.notes.length > 0
			? NOTES_HEADING_HEIGHT + programme.notes.length * NOTE_PASSAGE_HEIGHT
			: 0;
	const wanted = SHEET_CHROME_HEIGHT + rows * ACT_ROW_HEIGHT + notes;
	const available = typeof window === 'undefined' ? wanted : window.innerHeight - 64;
	return Math.max(440, Math.min(wanted, available));
}

const serif: CSSProperties = { fontFamily: PROGRAMME_SERIF };
/** The playbill's small print: mono capitals, widely spaced. */
const smallCaps = (spacing = '0.35em'): CSSProperties => ({
	fontFamily: PROGRAMME_MONO,
	fontSize: 10,
	letterSpacing: spacing,
	textTransform: 'uppercase',
	color: C.inkSoft,
});

/** Card stock: a sheen at the top, a faint laid line, and a deeper tone at the edge. */
const PAPER_BACKGROUND = [
	'radial-gradient(ellipse 120% 80% at 50% 0%, rgba(255, 255, 255, 0.35), transparent 60%)',
	'repeating-linear-gradient(0deg, rgba(42, 20, 64, 0.025) 0 1px, transparent 1px 4px)',
	`linear-gradient(90deg, ${C.paper}, ${C.paper} 70%, ${C.paperDeep})`,
].join(', ');

/** A small-caps text control on the review strip (Dismiss, Dismiss all). */
function StripButton({
	onClick,
	children,
	testId,
}: {
	onClick: () => void;
	children: ReactNode;
	testId: string;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="hover:underline focus-visible:underline outline-none"
			style={{ ...smallCaps('0.25em'), color: C.ink }}
			data-testid={testId}
		>
			{children}
		</button>
	);
}

export function AutoRunProgrammeModal({ theme }: AutoRunProgrammeModalProps) {
	const queue = useAutoRunReviewStore((state) => state.queue);
	const programmes = useAutoRunReviewStore((state) => state.programmes);
	const review = currentReview(queue);
	const programme = review ? programmes[review.entryId] : undefined;
	const total = queue.reviews.length;
	const [unreadableId, setUnreadableId] = useState<string | null>(null);

	// A queued run whose programme was not built at its finish (or whose build
	// failed then) is built now, when the user steps to it.
	const reviewId = review?.entryId;
	const reviewSessionId = review?.sessionId;
	useEffect(() => {
		if (!reviewId || programme) return;
		let live = true;
		void loadQueuedReview({ entryId: reviewId, sessionId: reviewSessionId }).then((loaded) => {
			if (live && !loaded) setUnreadableId(reviewId);
		});
		return () => {
			live = false;
		};
	}, [reviewId, reviewSessionId, programme]);

	// Left / Right step through the queue from wherever focus sits inside the
	// modal. Capture phase: Modal stops every keydown inside it from bubbling.
	const isTopLayer = useIsTopLayer(MODAL_PRIORITIES.AUTO_RUN_PROGRAMME);
	useEventListener(
		'keydown',
		(event) => {
			const key = event as KeyboardEvent;
			if (key.key !== 'ArrowLeft' && key.key !== 'ArrowRight') return;
			if (key.metaKey || key.ctrlKey || key.altKey || key.shiftKey) return;
			if (isTextEntryTarget(key.target)) return;
			key.preventDefault();
			stepAutoRunReview(key.key === 'ArrowRight' ? 'next' : 'prev');
		},
		{ enabled: isTopLayer && total > 1, capture: true }
	);

	if (!review) return null;
	const position = reviewPosition(queue);
	// The strip shows when there is a queue to step through, or a queued
	// completion to dismiss. A lone run opened from History looks as it always did.
	const showStrip = total > 1 || !review.transient;

	return (
		<Modal
			theme={theme}
			title={programme ? `Programme: ${programme.title}` : 'Auto Run Programme'}
			priority={MODAL_PRIORITIES.AUTO_RUN_PROGRAMME}
			onClose={closeAutoRunReview}
			showHeader={false}
			portal
			resizeKey="autoRunProgramme"
			defaultSize={{ width: 640, height: defaultHeight(programme) }}
			minSize={{ width: 520, height: 440 }}
			cardClassName="rounded-md select-none overflow-hidden"
			contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
			testId="auto-run-programme-modal"
		>
			<div
				className="relative flex-1 flex flex-col min-h-0 p-2.5"
				style={{ background: PAPER_BACKGROUND, color: C.ink, ...serif }}
			>
				<GhostIconButton
					onClick={closeAutoRunReview}
					ariaLabel="Close the programme"
					title="Close (Esc)"
					color={C.inkSoft}
					padding="p-1"
					className="absolute top-4 right-4 z-10"
					testId="auto-run-programme-close"
				>
					<X className="w-4 h-4" strokeWidth={1.8} />
				</GhostIconButton>

				{/* The gilt border, and the ink hairline inside it. */}
				<div className="flex-1 flex flex-col min-h-0 p-1" style={{ border: `2px solid ${C.gilt}` }}>
					<div
						className="flex-1 flex flex-col min-h-0 px-7 pt-5 pb-3"
						style={{ border: `1px solid ${C.rule}` }}
					>
						{showStrip && (
							<div
								className="shrink-0 flex items-center justify-between gap-3 mb-2"
								data-testid="auto-run-programme-queue"
							>
								{total > 1 && position ? (
									<Pager
										theme={theme}
										page={position.position}
										totalPages={total}
										label={reviewCounterText(queue) ?? undefined}
										itemNoun="Auto Run"
										ariaLabel="Finished Auto Runs"
										onPrev={() => stepAutoRunReview('prev')}
										onNext={() => stepAutoRunReview('next')}
										canGoPrev={canStepReview(queue, 'prev')}
										canGoNext={canStepReview(queue, 'next')}
										colors={{ text: C.ink, dim: C.inkSoft }}
										labelStyle={{ ...smallCaps('0.25em'), color: C.ink }}
										testId="auto-run-programme-pager"
									/>
								) : (
									<span />
								)}
								<div className="flex items-center gap-4">
									<StripButton
										onClick={() => dismissAutoRunReview(review.entryId)}
										testId="auto-run-programme-dismiss"
									>
										Dismiss
									</StripButton>
									{total > 1 && (
										<StripButton
											onClick={dismissAllAutoRunReviews}
											testId="auto-run-programme-dismiss-all"
										>
											Dismiss all
										</StripButton>
									)}
								</div>
							</div>
						)}

						{programme ? (
							<ProgrammeSheet key={programme.entryId} programme={programme} />
						) : (
							<p
								className="flex-1 flex items-center justify-center italic text-center"
								style={{ fontSize: 15, color: C.inkSoft }}
								data-testid="auto-run-programme-pending"
							>
								{unreadableId === review.entryId
									? 'This run has no programme to show. Its History entry is gone or was written before programmes were recorded.'
									: 'Setting the programme...'}
							</p>
						)}
					</div>
				</div>
			</div>
		</Modal>
	);
}

/** The sheet of one run: the head, the acts, the notes, the footer and its buttons. */
function ProgrammeSheet({ programme }: { programme: AutoRunProgramme }) {
	const [busy, setBusy] = useState<'save' | 'finish' | null>(null);
	const remaining = Math.max(0, programme.tasksTotal - programme.tasksCompleted);

	const handleSave = async () => {
		if (busy) return;
		setBusy('save');
		try {
			await saveAutoRunProgrammeImage(programme);
		} finally {
			setBusy(null);
		}
	};

	// A run that is finished off is reviewed: it leaves the queue, and the
	// modal closes so the user sees the new run start.
	const handleFinish = async () => {
		if (busy) return;
		setBusy('finish');
		try {
			if (await finishProgrammeTasks(programme)) {
				dismissAutoRunReview(programme.entryId);
				closeAutoRunReview();
			}
		} finally {
			setBusy(null);
		}
	};

	return (
		<>
			<img
				src={PROGRAMME_STAGE_ART}
				alt=""
				aria-hidden="true"
				draggable={false}
				className="w-full shrink-0 object-cover rounded-sm"
				style={{ height: 116, border: `1px solid ${C.rule}` }}
			/>

			{/* The head: kicker, title, sub line, over a double rule. */}
			<header className="shrink-0 text-center mt-4 relative pb-3 mb-3">
				<p style={smallCaps()}>{PROGRAMME_KICKER}</p>
				<h2
					className="mt-1.5 mb-1 truncate select-text"
					style={{
						fontSize: 30,
						lineHeight: 1.15,
						letterSpacing: '0.04em',
						textTransform: 'uppercase',
						color: C.ink,
					}}
					title={programme.title}
				>
					{programme.title}
				</h2>
				<p style={smallCaps('0.3em')}>{programmeSubLine(programme)}</p>
				<div
					aria-hidden="true"
					className="absolute left-0 right-0 bottom-0"
					style={{ borderBottom: `2px solid ${C.ink}` }}
				/>
				<div
					aria-hidden="true"
					className="absolute left-0 right-0"
					style={{ bottom: -5, borderBottom: `1px solid ${C.ink}` }}
				/>
			</header>

			<div className="flex-1 min-h-0 overflow-y-auto select-text pr-1">
				{/* The running order. */}
				<ol aria-label="Acts" className="mt-1">
					{programme.acts.map((act) => (
						<li
							key={act.numeral}
							className="flex items-baseline gap-2.5"
							style={{ height: ACT_ROW_HEIGHT, paddingTop: 8 }}
							title={act.document}
						>
							<span className="shrink-0 w-8" style={{ ...smallCaps('0.15em'), fontSize: 11 }}>
								{act.numeral}
							</span>
							<span className="min-w-0 truncate" style={{ fontSize: 17, flex: '0 1 auto' }}>
								{act.name}
							</span>
							<span
								aria-hidden="true"
								style={{
									flex: '1 0 1rem',
									borderBottom: `2px dotted ${C.rule}`,
									transform: 'translateY(-0.3em)',
								}}
							/>
							<span
								className="shrink-0"
								style={{ ...smallCaps('0.05em'), fontSize: 11, textTransform: 'none' }}
							>
								{act.time}
							</span>
							<span
								className="shrink-0 w-16 text-right"
								style={{
									fontFamily: PROGRAMME_MONO,
									fontSize: 12,
									color: act.finished ? C.ink : C.rust,
								}}
							>
								{act.tally}
							</span>
						</li>
					))}
					{programme.omittedActs > 0 && (
						<li className="text-center italic text-sm pt-2" style={{ color: C.inkSoft }}>
							and {programme.omittedActs} more {programme.omittedActs === 1 ? 'act' : 'acts'}
						</li>
					)}
				</ol>

				{programme.notes.length > 0 && (
					<section className="mt-5" aria-label={PROGRAMME_NOTES_HEADING}>
						<p
							className="pb-1.5 mb-2"
							style={{ ...smallCaps(), borderBottom: `1px solid ${C.ink}` }}
						>
							{PROGRAMME_NOTES_HEADING}
						</p>
						{programme.notes.map((note, index) => (
							<p key={note.act ?? index} className="mb-2" style={{ fontSize: 15, lineHeight: 1.5 }}>
								{note.act && (
									<span className="mr-2" style={{ ...smallCaps('0.2em'), color: C.rust }}>
										{note.act}
									</span>
								)}
								{note.text}
							</p>
						))}
					</section>
				)}

				{programme.undoneLine && (
					<p className="italic mt-2 mb-1" style={{ fontSize: 13, lineHeight: 1.45, color: C.rust }}>
						{programme.undoneLine}
					</p>
				)}
			</div>

			<dl
				className="shrink-0 flex justify-around mt-3 pt-3 text-center select-text"
				style={{ borderTop: `1px solid ${C.rule}` }}
			>
				{programmeFooter(programme).map(([label, value]) => (
					<div key={label} className="min-w-0 px-2">
						<dt style={smallCaps('0.25em')}>{label}</dt>
						<dd className="truncate mt-0.5" style={{ fontSize: 19 }}>
							{value}
						</dd>
					</div>
				))}
			</dl>

			<div className="shrink-0 flex items-center justify-center gap-3 mt-4">
				<TheatreButton
					tone="velvet"
					onClick={handleSave}
					disabled={busy !== null}
					className="px-4"
					style={serif}
				>
					{busy === 'save' ? 'Saving...' : 'Save as image'}
				</TheatreButton>
				{programme.tasksRemain && (
					<TheatreButton
						tone="gold"
						onClick={handleFinish}
						disabled={busy !== null}
						className="px-4"
						style={serif}
					>
						{remaining > 1 ? 'Finish the last tasks' : 'Finish the last task'}
					</TheatreButton>
				)}
			</div>

			<p className="shrink-0 text-center mt-3" style={{ ...smallCaps('0.18em'), fontSize: 9 }}>
				{PROGRAMME_COLOPHON}
			</p>
		</>
	);
}
