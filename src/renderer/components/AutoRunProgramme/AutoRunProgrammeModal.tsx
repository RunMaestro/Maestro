/**
 * The printed programme of one finished Auto Run.
 *
 * Opened only on request: "View programme" on the finished notice, the same
 * button on the run's History entry, or "Show last Auto Run programme" in the
 * command palette. It never opens by itself.
 *
 * The sheet is drawn in the DOM here and on a canvas by `programmeImage.ts`
 * ("Save as image"); both read the one `AutoRunProgramme` model, so the saved
 * image and the screen say the same thing.
 */

import { useState, type CSSProperties } from 'react';
import type { AutoRunProgramme } from '../../../shared/autoRunProgramme';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { finishProgrammeTasks, saveAutoRunProgrammeImage } from '../../services/autoRunProgramme';
import type { Theme } from '../../types';
import { Modal } from '../ui/Modal';
import {
	PROGRAMME_COLORS as C,
	PROGRAMME_KICKER,
	PROGRAMME_SERIF,
	PROGRAMME_STAGE_ART,
} from './programmeStyle';

export interface AutoRunProgrammeModalProps {
	theme: Theme;
	programme: AutoRunProgramme;
	onClose: () => void;
}

/** Acts shown before the list scrolls: the sheet fits a 1440x900 window up to here. */
const ACTS_BEFORE_SCROLL = 8;
const ACT_ROW_HEIGHT = 40;
/** Everything on the sheet but the act rows. */
const SHEET_CHROME_HEIGHT = 470;

function defaultHeight(actCount: number): number {
	const rows = Math.min(Math.max(actCount, 1), ACTS_BEFORE_SCROLL);
	const wanted = SHEET_CHROME_HEIGHT + rows * ACT_ROW_HEIGHT;
	const available = typeof window === 'undefined' ? wanted : window.innerHeight - 64;
	return Math.max(420, Math.min(wanted, available));
}

const serif: CSSProperties = { fontFamily: PROGRAMME_SERIF };

export function AutoRunProgrammeModal({ theme, programme, onClose }: AutoRunProgrammeModalProps) {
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

	const handleFinish = async () => {
		if (busy) return;
		setBusy('finish');
		try {
			if (await finishProgrammeTasks(programme)) onClose();
		} finally {
			setBusy(null);
		}
	};

	const footer: Array<[string, string]> = [
		['Conductor', programme.conductor],
		['Running time', programme.runningTime],
	];
	if (programme.boxOffice) footer.push(['Box office', programme.boxOffice]);

	return (
		<Modal
			theme={theme}
			title={`Programme: ${programme.title}`}
			priority={MODAL_PRIORITIES.AUTO_RUN_PROGRAMME}
			onClose={onClose}
			showHeader={false}
			portal
			resizeKey="autoRunProgramme"
			defaultSize={{ width: 640, height: defaultHeight(programme.acts.length) }}
			minSize={{ width: 520, height: 420 }}
			cardClassName="rounded-lg select-none overflow-hidden"
			contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
			testId="auto-run-programme-modal"
		>
			<div
				className="flex-1 flex flex-col min-h-0 p-3"
				style={{ backgroundColor: C.paper, color: C.ink, ...serif }}
			>
				{/* The gold double rule round the sheet. */}
				<div className="flex-1 flex flex-col min-h-0 p-1" style={{ border: `2px solid ${C.rule}` }}>
					<div
						className="flex-1 flex flex-col min-h-0 px-6 pt-4 pb-4"
						style={{ border: `1px solid ${C.rule}` }}
					>
						<img
							src={PROGRAMME_STAGE_ART}
							alt=""
							aria-hidden="true"
							draggable={false}
							className="w-full shrink-0 object-cover"
							style={{ height: 150, border: `1px solid ${C.rule}` }}
						/>

						<div className="shrink-0 text-center mt-4">
							<div className="italic text-base">{PROGRAMME_KICKER}</div>
							<h2
								className="text-4xl font-semibold leading-tight mt-1 truncate select-text"
								style={{ color: C.title }}
								title={programme.title}
							>
								{programme.title}
							</h2>
							<div className="text-base mt-1">{programme.subtitle}</div>
						</div>

						<ol className="flex-1 min-h-0 overflow-y-auto mt-4 select-text" aria-label="Acts">
							{programme.acts.map((act) => (
								<li
									key={act.numeral}
									className="flex items-baseline gap-4 px-2"
									style={{ height: ACT_ROW_HEIGHT, borderBottom: `1px solid ${C.rule}8c` }}
								>
									<span
										className="w-10 shrink-0 text-lg font-semibold"
										style={{ color: C.numeral, lineHeight: `${ACT_ROW_HEIGHT}px` }}
									>
										{act.numeral}
									</span>
									<span className="flex-1 min-w-0 truncate text-lg" title={act.name}>
										{act.name}
									</span>
									<span className="shrink-0 italic text-sm" style={{ color: C.caption }}>
										{act.time}
									</span>
									<span className="w-20 shrink-0 text-right text-lg">{act.tally}</span>
								</li>
							))}
							{programme.omittedActs > 0 && (
								<li className="text-center italic text-sm pt-2" style={{ color: C.caption }}>
									and {programme.omittedActs} more {programme.omittedActs === 1 ? 'act' : 'acts'}
								</li>
							)}
						</ol>

						{programme.undoneLine && (
							<p
								className="shrink-0 text-center italic text-base mt-3 select-text"
								style={{ color: C.undone }}
							>
								{programme.undoneLine}
							</p>
						)}

						<dl className="shrink-0 flex justify-around mt-4 text-center select-text">
							{footer.map(([label, value]) => (
								<div key={label} className="min-w-0 px-2">
									<dt className="italic text-sm" style={{ color: C.caption }}>
										{label}
									</dt>
									<dd className="text-xl truncate">{value}</dd>
								</div>
							))}
						</dl>

						<div className="shrink-0 flex items-center justify-center gap-3 mt-4">
							<button
								type="button"
								onClick={handleSave}
								disabled={busy !== null}
								className="px-4 py-1.5 rounded text-sm font-semibold disabled:opacity-60"
								style={{ backgroundColor: C.primaryButton, color: C.primaryButtonInk, ...serif }}
							>
								{busy === 'save' ? 'Saving...' : 'Save as image'}
							</button>
							{programme.tasksRemain && (
								<button
									type="button"
									onClick={handleFinish}
									disabled={busy !== null}
									className="px-4 py-1.5 rounded text-sm font-semibold disabled:opacity-60"
									style={{
										backgroundColor: C.secondaryButton,
										color: C.secondaryButtonInk,
										...serif,
									}}
								>
									{remaining > 1 ? 'Finish the last tasks' : 'Finish the last task'}
								</button>
							)}
							<button
								type="button"
								onClick={onClose}
								className="px-3 py-1.5 rounded text-sm underline-offset-2 hover:underline"
								style={{ color: C.ink, ...serif }}
							>
								Close
							</button>
						</div>
					</div>
				</div>
			</div>
		</Modal>
	);
}
