/**
 * The printed programme of a finished Auto Run, one run at a time.
 *
 * It opens by itself when a run finishes, but only while the user is on the
 * agent that ran it (`useAutoRunReviewAutoOpen()`), and on request from any
 * agent: "View programme" on the finished notice, the same button on the run's
 * History entry, or "Show last Auto Run programme" in the command palette (and
 * its hotkey).
 *
 * It is a view over the review queue (`autoRunReviewStore`), one agent at a
 * time: when that agent finished several runs, the strip at the top says
 * "Auto Run 2 of 5" and steps through them (the arrows, or Left / Right),
 * Dismiss takes the run on screen out of the queue and shows the agent's next,
 * and Dismiss all clears the agent's runs. A run of the same agent that
 * finishes while the modal is open joins; the counter grows and the run on
 * screen stays. Escape and the X close the modal and keep the queue.
 *
 * "Don't show this again" at the foot stops it opening by itself
 * (`autoRunProgrammeAutoOpen`). The sheet stays up and the same spot then says
 * where to turn it back on, with a button that does.
 *
 * Set as the playbill on runmaestro.ai, on cream card stock under a light theme
 * and midnight velvet under a dark one (`programmeStock()`): a status banner
 * (complete, stopped with tasks left, aborted) naming the agent, a mono kicker
 * over the title, a double rule, the running order with leader dots, then the
 * Programme Notes. The sheet is drawn in the DOM here and on a canvas by
 * `programmeImage.ts` ("Save as image"); both read the one `AutoRunProgramme`
 * model, so the saved image and the screen say the same thing.
 */

import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { X } from 'lucide-react';
import {
	programmeAgentLine,
	programmeHeadline,
	type AutoRunProgramme,
} from '../../../shared/autoRunProgramme';
import {
	agentReviews,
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
import { useSettingsStore } from '../../stores/settingsStore';
import type { Theme } from '../../types';
import { isTextEntryTarget } from '../../utils/messageScrollNavigation';
import { GhostIconButton } from '../ui/GhostIconButton';
import { Modal } from '../ui/Modal';
import { Pager } from '../ui/Pager';
import { ScrollingText } from '../ui/ScrollingText';
import { TheatreButton } from '../ui/TheatreButton';
import {
	PROGRAMME_BANNER_FILLS,
	PROGRAMME_BANNER_INK,
	PROGRAMME_COLOPHON,
	PROGRAMME_KICKER,
	PROGRAMME_MONO,
	PROGRAMME_NOTES_HEADING,
	PROGRAMME_SERIF,
	PROGRAMME_SMALL_CAPS_TRACKING,
	PROGRAMME_STAGE_ART,
	PROGRAMME_STRONG_WEIGHT,
	PROGRAMME_TEXT_WEIGHT,
	programmeFooter,
	programmeStock,
	programmeSubLine,
	type ProgrammeStock,
} from './programmeStyle';

export interface AutoRunProgrammeModalProps {
	theme: Theme;
}

/** Acts shown before the sheet scrolls: it fits a 1440x900 window up to here. */
const ACTS_BEFORE_SCROLL = 8;
const ACT_ROW_HEIGHT = 36;
/** Acts the running order keeps in view however small the window: the stage art gives way first. */
const ACTS_ALWAYS_SHOWN = 3;
/** The stage art strip under the banner; it shrinks to nothing before the acts do. */
const STAGE_ART_HEIGHT = 64;
/** Everything on the sheet but the act rows and the notes: banner, art, head, footer, buttons. */
const SHEET_CHROME_HEIGHT = 600;
/** Smallest sheet: the banner, the head, three acts and the footer still fit. */
const MIN_SHEET_HEIGHT = 590;
/** Room the notes take, estimated before they render: a heading and a few lines per passage. */
const NOTES_HEADING_HEIGHT = 44;
const NOTE_PASSAGE_HEIGHT = 122;

function defaultHeight(programme: AutoRunProgramme | undefined): number {
	if (!programme) return 640;
	const rows = Math.min(Math.max(programme.acts.length, 1), ACTS_BEFORE_SCROLL);
	const notes =
		programme.notes.length > 0
			? NOTES_HEADING_HEIGHT + programme.notes.length * NOTE_PASSAGE_HEIGHT
			: 0;
	const wanted = SHEET_CHROME_HEIGHT + rows * ACT_ROW_HEIGHT + notes;
	const available = typeof window === 'undefined' ? wanted : window.innerHeight - 64;
	return Math.max(MIN_SHEET_HEIGHT, Math.min(wanted, available));
}

/** The stock's colours as CSS variables, set once on the sheet's root (`stockVars()`). */
const C: ProgrammeStock = {
	paper: 'var(--programme-paper)',
	paperDeep: 'var(--programme-paperDeep)',
	sheen: 'var(--programme-sheen)',
	sheenEnd: 'var(--programme-sheenEnd)',
	ink: 'var(--programme-ink)',
	inkSoft: 'var(--programme-inkSoft)',
	rule: 'var(--programme-rule)',
	rust: 'var(--programme-rust)',
	gilt: 'var(--programme-gilt)',
};

function stockVars(stock: ProgrammeStock): CSSProperties {
	return Object.fromEntries(
		Object.entries(stock).map(([name, color]) => [`--programme-${name}`, color])
	);
}

const serif: CSSProperties = { fontFamily: PROGRAMME_SERIF };
/** The playbill's small print: mono capitals, lightly tracked so they still read. */
const smallCaps = (fontSize = 13): CSSProperties => ({
	fontFamily: PROGRAMME_MONO,
	fontSize,
	fontWeight: PROGRAMME_STRONG_WEIGHT,
	letterSpacing: `${PROGRAMME_SMALL_CAPS_TRACKING}em`,
	textTransform: 'uppercase',
	color: C.inkSoft,
});

/** Card stock: a sheen at the top and a deeper tone at the edge. No texture under the type. */
const PAPER_BACKGROUND = [
	`radial-gradient(ellipse 120% 80% at 50% 0%, ${C.sheen}, ${C.sheenEnd} 60%)`,
	`linear-gradient(90deg, ${C.paper}, ${C.paper} 70%, ${C.paperDeep})`,
].join(', ');

/** A small-caps text control on the sheet (Dismiss, Dismiss all, Don't show this again). */
function TextButton({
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
			style={{ ...smallCaps(), color: C.ink }}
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
	// The review steps through the runs of the agent on screen only.
	const total = review ? agentReviews(queue, review.sessionId).length : 0;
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
	const stock = programmeStock(theme);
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
			defaultSize={{ width: 700, height: defaultHeight(programme) }}
			minSize={{ width: 520, height: MIN_SHEET_HEIGHT }}
			cardClassName="rounded-md select-none overflow-hidden"
			contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
			testId="auto-run-programme-modal"
		>
			<div
				className="relative flex-1 flex flex-col min-h-0 p-2.5"
				style={{
					...stockVars(stock),
					background: PAPER_BACKGROUND,
					color: C.ink,
					fontWeight: PROGRAMME_TEXT_WEIGHT,
					// Gelasio's default digits dip below the line; these stand level.
					fontVariantNumeric: 'lining-nums',
					...serif,
				}}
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
										labelStyle={{ ...smallCaps(13), color: C.ink }}
										testId="auto-run-programme-pager"
									/>
								) : (
									<span />
								)}
								<div className="flex items-center gap-4">
									<TextButton
										onClick={() => dismissAutoRunReview(review.entryId)}
										testId="auto-run-programme-dismiss"
									>
										Dismiss
									</TextButton>
									{total > 1 && (
										<TextButton
											onClick={() => dismissAllAutoRunReviews({ sessionId: review.sessionId })}
											testId="auto-run-programme-dismiss-all"
										>
											Dismiss all
										</TextButton>
									)}
								</div>
							</div>
						)}

						{programme ? (
							<ProgrammeSheet key={programme.entryId} programme={programme} stock={stock} />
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
function ProgrammeSheet({
	programme,
	stock,
}: {
	programme: AutoRunProgramme;
	stock: ProgrammeStock;
}) {
	const [busy, setBusy] = useState<'save' | 'finish' | null>(null);
	const remaining = Math.max(0, programme.tasksTotal - programme.tasksCompleted);

	const handleSave = async () => {
		if (busy) return;
		setBusy('save');
		try {
			await saveAutoRunProgrammeImage(programme, stock);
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
			<ProgrammeBanner programme={programme} />

			{/* A band of the stage: it gives up its height before the running order does. */}
			<img
				src={PROGRAMME_STAGE_ART}
				alt=""
				aria-hidden="true"
				draggable={false}
				className="w-full object-cover rounded-sm mt-2"
				style={{ flex: `0 1 ${STAGE_ART_HEIGHT}px`, minHeight: 0, border: `1px solid ${C.rule}` }}
				data-testid="auto-run-programme-stage"
			/>

			{/* The head: kicker, title, sub line, over a double rule. */}
			<header className="shrink-0 text-center mt-3 relative pb-3 mb-3">
				<p style={smallCaps()}>{PROGRAMME_KICKER}</p>
				<h2
					className="mt-1.5 mb-1 select-text"
					style={{
						fontSize: 30,
						fontWeight: PROGRAMME_STRONG_WEIGHT,
						lineHeight: 1.15,
						letterSpacing: '0.04em',
						textTransform: 'uppercase',
						color: C.ink,
					}}
				>
					<ScrollingText text={programme.title} />
				</h2>
				<p style={smallCaps(13)}>{programmeSubLine(programme)}</p>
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

			<div
				className="flex-1 overflow-y-auto select-text pr-1"
				style={{
					minHeight: Math.min(programme.acts.length, ACTS_ALWAYS_SHOWN) * ACT_ROW_HEIGHT + 4,
				}}
				data-testid="auto-run-programme-acts"
			>
				{/* The running order. */}
				<ol aria-label="Acts" className="mt-1">
					{programme.acts.map((act) => (
						<li
							key={act.numeral}
							className="flex items-baseline gap-2.5"
							style={{ height: ACT_ROW_HEIGHT, paddingTop: 8 }}
							title={act.document}
						>
							<span className="shrink-0 w-9" style={smallCaps(13)}>
								{act.numeral}
							</span>
							<span className="min-w-0 truncate" style={{ fontSize: 18, flex: '0 1 auto' }}>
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
								style={{ ...smallCaps(14), letterSpacing: 0, textTransform: 'none' }}
							>
								{act.time}
							</span>
							<span
								className="shrink-0 w-16 text-right"
								style={{
									fontFamily: PROGRAMME_MONO,
									fontSize: 14,
									fontWeight: PROGRAMME_STRONG_WEIGHT,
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
							style={{ ...smallCaps(13), borderBottom: `1px solid ${C.ink}` }}
						>
							{PROGRAMME_NOTES_HEADING}
						</p>
						{programme.notes.map((note, index) => (
							<p
								key={note.act ?? index}
								className="mb-2"
								style={{ fontSize: 17, lineHeight: 1.55 }}
							>
								{note.act && (
									<span className="mr-2" style={{ ...smallCaps(), color: C.rust }}>
										{note.act}
									</span>
								)}
								{note.text}
							</p>
						))}
					</section>
				)}

				{programme.undoneLine && (
					<p className="mt-2 mb-1" style={{ fontSize: 15, lineHeight: 1.45, color: C.rust }}>
						{programme.undoneLine}
					</p>
				)}
			</div>

			<dl
				className="shrink-0 flex justify-around mt-3 pt-3 text-center select-text"
				style={{ borderTop: `1px solid ${C.rule}` }}
			>
				{programmeFooter(programme).map(({ label, value, detail }) => (
					<div key={label} className="min-w-0 px-2">
						<dt style={smallCaps()}>{label}</dt>
						<dd className="truncate mt-0.5" style={{ fontSize: 20 }} title={value}>
							{value}
						</dd>
						{detail && (
							<dd className="truncate" style={smallCaps()}>
								{detail}
							</dd>
						)}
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

			<AutoOpenControl />

			<p className="shrink-0 text-center mt-3" style={smallCaps(12)}>
				{PROGRAMME_COLOPHON}
			</p>
		</>
	);
}

/** Stop the programme opening by itself, and, once stopped, the way to turn it back on. */
function AutoOpenControl() {
	const autoOpen = useSettingsStore((state) => state.autoRunProgrammeAutoOpen);
	const setAutoOpen = useSettingsStore((state) => state.setAutoRunProgrammeAutoOpen);
	return (
		<div
			className="shrink-0 flex flex-wrap items-center justify-center gap-x-3 mt-3 text-center"
			aria-live="polite"
			data-testid="auto-run-programme-auto-open"
		>
			{!autoOpen && (
				<span style={{ fontSize: 14 }}>
					Opens only when you ask. Change this in Settings &gt; Automation.
				</span>
			)}
			<TextButton
				onClick={() => setAutoOpen(!autoOpen)}
				testId="auto-run-programme-auto-open-toggle"
			>
				<span className="underline underline-offset-4">
					{autoOpen ? "Don't show this again" : 'Turn back on'}
				</span>
			</TextButton>
		</div>
	);
}

/**
 * The status across the top of the sheet: how the run ended, in the banner's
 * colour (green complete, amber stopped with tasks left, red aborted), and the
 * agent that ran it.
 */
function ProgrammeBanner({ programme }: { programme: AutoRunProgramme }) {
	const agentLine = programmeAgentLine(programme);
	return (
		<div
			role="status"
			className="shrink-0 text-center rounded-sm px-4 py-2.5 select-text"
			style={{ background: PROGRAMME_BANNER_FILLS[programme.outcome], color: PROGRAMME_BANNER_INK }}
			data-testid="auto-run-programme-banner"
			data-outcome={programme.outcome}
		>
			<p
				style={{
					fontSize: 22,
					fontWeight: 700,
					lineHeight: 1.2,
					letterSpacing: '0.08em',
					textTransform: 'uppercase',
				}}
			>
				{programmeHeadline(programme)}
			</p>
			{agentLine && (
				<p className="truncate" style={{ fontSize: 16, lineHeight: 1.35 }} title={agentLine}>
					{agentLine}
				</p>
			)}
		</div>
	);
}
