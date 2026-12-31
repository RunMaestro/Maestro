import { useState } from 'react';
import { Target, Flag, Infinity as InfinityIcon, Maximize2, Hourglass } from 'lucide-react';
import type { Session, Theme } from '../types';
import { useResizableTextarea } from '../hooks/ui/useResizableTextarea';
import { AgentPromptComposerModal } from './AgentPromptComposerModal';
import { GoalVerifyCommandField } from './GoalVerifyCommandField';
import { ToggleSwitch } from './ui/ToggleSwitch';
import { Slider } from './widgets/input/Slider';
import { DURATION_MS } from '../../shared/duration';
import { formatTimestamp } from '../../shared/formatters';
import {
	GOAL_PERSIST_DEFAULT_HOURS,
	GOAL_PERSIST_HOURS_STEPS,
	formatGoalPersistHours,
	formatGoalPersistShort,
} from '../../shared/goalDriven/goalPersistence';

// The slider is discrete: its value is an index into the hour steps, and each
// stop is named on the track (6h, 12h, 18h, 1d ... 7d).
const PERSIST_TICK_LABELS = GOAL_PERSIST_HOURS_STEPS.map(formatGoalPersistShort);

interface GoalConfigPanelProps {
	theme: Theme;
	/** The agent the run belongs to. */
	agent: Session | undefined;
	/** The free-text objective the agent pursues. */
	goal: string;
	/** Free-text guidance on what "done" looks like and when to declare a deadlock. */
	exitCriteria: string;
	/** Command Maestro runs to check a completion claim. Blank = no check. */
	verifyCommand: string;
	/** Maximum iterations before forcing a stop. `null` = run indefinitely. */
	maxIterations: number | null;
	/** Hours the run persists whatever the agent reports (one of `GOAL_PERSIST_HOURS_STEPS`). `null` = off. */
	persistHours: number | null;
	onGoalChange: (value: string) => void;
	onExitCriteriaChange: (value: string) => void;
	onVerifyCommandChange: (value: string) => void;
	onMaxIterationsChange: (value: number | null) => void;
	onPersistHoursChange: (value: number | null) => void;
}

// Default iteration cap applied when the user turns OFF "Infinite". Picking a
// small bounded number keeps a first run from looping forever by accident.
const DEFAULT_MAX_ITERATIONS = 10;

// Starting heights for the two free-text boxes before the user has ever dragged
// a grip. They also act as the floor a remembered height is clamped to.
const GOAL_MIN_HEIGHT = 96;
const EXIT_CRITERIA_MIN_HEIGHT = 80;

/**
 * Body of the Goal-Driven tab in the Auto Run modal. Swaps the document picker
 * for the inputs that feed the goal engine (see
 * src/shared/goalDriven/types.ts → GoalRunConfig): a free-text goal, free-text
 * exit criteria, an optional verify command, and an iteration cap with an
 * "Infinite" escape hatch that mirrors the loop "∞ / max" affordance in
 * DocumentsPanel. Below them, Persistence keeps the run going for a chosen window (6 hours to 7 days) whatever the
 * agent reports (src/shared/goalDriven/goalPersistence.ts); while it is on the
 * iteration cap does not apply, so its control is disabled.
 */
export function GoalConfigPanel({
	theme,
	agent,
	goal,
	exitCriteria,
	verifyCommand,
	maxIterations,
	persistHours,
	onGoalChange,
	onExitCriteriaChange,
	onVerifyCommandChange,
	onMaxIterationsChange,
	onPersistHoursChange,
}: GoalConfigPanelProps) {
	const isInfinite = maxIterations === null;
	const isPersisting = persistHours !== null;

	// Which free-text field (if any) is open in the full-screen editor. Both the
	// goal and exit criteria reuse AgentPromptComposerModal for a large editor,
	// with template variables hidden since these are fed to the goal engine
	// verbatim rather than substituted.
	const [composerField, setComposerField] = useState<'goal' | 'exitCriteria' | null>(null);

	// A goal and its exit criteria are prose the user writes at length, so the
	// height they drag each box to is a preference that outlives the modal and
	// the app. Separate size keys: a goal is usually longer than its criteria,
	// and a height dragged for one is the wrong height for the other. The modal
	// body scrolls, so no cap beyond the hook's viewport clamp is needed.
	const goalResize = useResizableTextarea({
		sizeKey: 'autorun-goal',
		defaultHeight: GOAL_MIN_HEIGHT,
		minHeight: GOAL_MIN_HEIGHT,
	});
	const exitCriteriaResize = useResizableTextarea({
		sizeKey: 'autorun-exit-criteria',
		defaultHeight: EXIT_CRITERIA_MIN_HEIGHT,
		minHeight: EXIT_CRITERIA_MIN_HEIGHT,
	});

	return (
		<div className="mb-6 flex flex-col gap-5 select-text">
			{/* Goal */}
			<div className="flex flex-col gap-2">
				<div className="flex items-center gap-2">
					<Target className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
					<label className="text-xs font-bold uppercase" style={{ color: theme.colors.textDim }}>
						Goal
					</label>
				</div>
				<p className="text-xs" style={{ color: theme.colors.textDim }}>
					Describe what you want the agent to accomplish. The agent makes one increment of real
					progress per iteration and reports back, until it's done.
				</p>
				<div className="relative">
					<textarea
						ref={goalResize.textareaRef}
						value={goal}
						onChange={(e) => onGoalChange(e.target.value)}
						className="w-full p-3 pr-10 rounded border bg-transparent outline-none resize-y text-sm"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
							minHeight: `${GOAL_MIN_HEIGHT}px`,
							...goalResize.style,
						}}
						placeholder="e.g. Migrate the settings store from Redux to Zustand and keep all tests green."
					/>
					<button
						type="button"
						onClick={() => setComposerField('goal')}
						className="absolute top-2 right-2 p-1.5 rounded hover:bg-white/10 transition-colors"
						style={{ color: theme.colors.textDim }}
						title="Expand editor"
					>
						<Maximize2 className="w-4 h-4" />
					</button>
				</div>
			</div>

			{/* Exit Criteria */}
			<div className="flex flex-col gap-2">
				<div className="flex items-center gap-2">
					<Flag className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
					<label className="text-xs font-bold uppercase" style={{ color: theme.colors.textDim }}>
						Exit Criteria
					</label>
				</div>
				<p className="text-xs" style={{ color: theme.colors.textDim }}>
					Spell out what "done" looks like and when the agent should declare a deadlock instead of
					spinning. This guides the agent. Maestro does not check it.
				</p>
				<div className="relative">
					<textarea
						ref={exitCriteriaResize.textareaRef}
						value={exitCriteria}
						onChange={(e) => onExitCriteriaChange(e.target.value)}
						className="w-full p-3 pr-10 rounded border bg-transparent outline-none resize-y text-sm"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
							minHeight: `${EXIT_CRITERIA_MIN_HEIGHT}px`,
							...exitCriteriaResize.style,
						}}
						placeholder="e.g. Done when no Redux imports remain and the store docs are updated. Deadlock if a test can't be made to pass after two tries."
					/>
					<button
						type="button"
						onClick={() => setComposerField('exitCriteria')}
						className="absolute top-2 right-2 p-1.5 rounded hover:bg-white/10 transition-colors"
						style={{ color: theme.colors.textDim }}
						title="Expand editor"
					>
						<Maximize2 className="w-4 h-4" />
					</button>
				</div>
			</div>

			{/* Keyed by where the command runs: a result from another checkout is void. */}
			<GoalVerifyCommandField
				key={JSON.stringify([
					agent?.id,
					agent?.cwd,
					agent?.customEnvVars,
					agent?.sessionSshRemoteConfig,
				])}
				theme={theme}
				agent={agent}
				value={verifyCommand}
				onChange={onVerifyCommandChange}
				isPersisting={isPersisting}
			/>

			{/* Iteration limit (no cap applies while the run persists) */}
			<fieldset
				disabled={isPersisting}
				className="flex flex-col gap-2"
				style={{ opacity: isPersisting ? 0.5 : 1 }}
			>
				<label className="text-xs font-bold uppercase" style={{ color: theme.colors.textDim }}>
					Iteration Limit
				</label>
				<p className="text-xs" style={{ color: theme.colors.textDim }}>
					{isPersisting
						? 'Persistence is on, so the run has no iteration cap: it runs until the window closes.'
						: 'Maximum agent iterations before the run stops. Choose Infinite to run until the goal is reached or a deadlock is detected.'}
				</p>
				<div className="flex items-center gap-2">
					{/* Infinite / numeric segmented toggle - mirrors the loop ∞/max control */}
					<div
						className="flex items-center rounded-lg border overflow-hidden"
						style={{ borderColor: theme.colors.border }}
					>
						<button
							type="button"
							// The fieldset disables these in the app; each says so itself too, so
							// a runtime that ignores fieldset disabling (jsdom) cannot click them.
							disabled={isPersisting}
							onClick={() => onMaxIterationsChange(null)}
							className={`flex items-center gap-1 px-2.5 py-1 text-xs font-medium transition-colors ${
								isInfinite ? 'bg-white/10' : 'hover:bg-white/5'
							}`}
							style={{ color: isInfinite ? theme.colors.accent : theme.colors.textDim }}
							title="Run until the goal is reached or a deadlock is detected"
						>
							<InfinityIcon className="w-3.5 h-3.5" />
							Infinite
						</button>
						<button
							type="button"
							disabled={isPersisting}
							onClick={() => {
								if (isInfinite) {
									onMaxIterationsChange(DEFAULT_MAX_ITERATIONS);
								}
							}}
							className={`px-2.5 py-1 text-xs font-medium transition-colors border-l ${
								!isInfinite ? 'bg-white/10' : 'hover:bg-white/5'
							}`}
							style={{
								color: !isInfinite ? theme.colors.accent : theme.colors.textDim,
								borderColor: theme.colors.border,
							}}
							title="Cap the number of iterations"
						>
							Limit
						</button>
					</div>

					{/* Numeric input - only meaningful when a finite cap is selected */}
					{!isInfinite && (
						<input
							type="number"
							min={1}
							disabled={isPersisting}
							value={maxIterations ?? DEFAULT_MAX_ITERATIONS}
							onChange={(e) => {
								const parsed = parseInt(e.target.value, 10);
								onMaxIterationsChange(Number.isFinite(parsed) && parsed > 0 ? parsed : 1);
							}}
							className="w-20 px-2 py-1 rounded border bg-transparent outline-none text-sm font-mono"
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
							aria-label="Maximum iterations"
						/>
					)}
				</div>
			</fieldset>

			{/* Persistence */}
			<div className="flex flex-col gap-2">
				<div className="flex items-center justify-between gap-3">
					<div className="flex items-center gap-2">
						<Hourglass className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
						<label className="text-xs font-bold uppercase" style={{ color: theme.colors.textDim }}>
							Persistence
						</label>
					</div>
					<ToggleSwitch
						checked={isPersisting}
						onChange={(on) => onPersistHoursChange(on ? GOAL_PERSIST_DEFAULT_HOURS : null)}
						theme={theme}
						size="sm"
						ariaLabel="Persist the run for a set time"
					/>
				</div>
				<p className="text-xs" style={{ color: theme.colors.textDim }}>
					Keep the run going for a set time, whatever the agent reports. A finished goal turns into
					hardening and a stall into a new approach. Only Stop or the end of the window ends the
					run.
				</p>
				{isPersisting && (
					<div className="flex flex-col gap-1">
						<Slider
							theme={theme}
							label="Persist for"
							value={Math.max(0, GOAL_PERSIST_HOURS_STEPS.indexOf(persistHours))}
							onChange={(index) =>
								onPersistHoursChange(GOAL_PERSIST_HOURS_STEPS[index] ?? GOAL_PERSIST_DEFAULT_HOURS)
							}
							tickLabels={PERSIST_TICK_LABELS}
							formatValue={(index) =>
								formatGoalPersistHours(
									GOAL_PERSIST_HOURS_STEPS[index] ?? GOAL_PERSIST_DEFAULT_HOURS
								)
							}
						/>
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							Runs until about{' '}
							{formatTimestamp(Date.now() + persistHours * DURATION_MS.hour, 'full')} if started
							now.
						</p>
					</div>
				)}
			</div>

			{/* Full-screen editor for whichever free-text field was expanded. */}
			<AgentPromptComposerModal
				isOpen={composerField !== null}
				onClose={() => setComposerField(null)}
				theme={theme}
				initialValue={composerField === 'exitCriteria' ? exitCriteria : goal}
				onSubmit={(value) => {
					if (composerField === 'exitCriteria') {
						onExitCriteriaChange(value);
					} else {
						onGoalChange(value);
					}
				}}
				title={composerField === 'exitCriteria' ? 'Exit Criteria Editor' : 'Goal Editor'}
				placeholder={
					composerField === 'exitCriteria'
						? 'Describe what "done" looks like and when to declare a deadlock...'
						: 'Describe what you want the agent to accomplish...'
				}
				showTemplateVariables={false}
			/>
		</div>
	);
}
