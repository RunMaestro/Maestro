/**
 * CrewKudosAwardForm - Shared Manager Stamp & Kudos (Non-VV) award form used by
 * both `CrewDossierView` and `CrewWatercoolerView` (INV-CREW-FUN-01).
 */

import { useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import type { Theme } from '../../types';
import { MAX_COMMENDATION_CHARS } from '../../../shared/crew/constants';
import type { CrewRosterAction } from '../../../shared/crew/types';
import { useCrewStore } from '../../stores/crewStore';
import { SegmentedControl } from '../ui/SegmentedControl';
import { sanitizeBoardDisplayText } from './crewTheme';

export type CrewKudosStamp = 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted';

export interface CrewKudosTaskOption {
	taskId: string;
	title: string;
	label: string;
	workspaceHash?: string;
}

export interface CrewKudosAwardFormProps {
	theme: Theme;
	personaId: string | null;
	personaDisplayName: string;
	taskOptions: readonly CrewKudosTaskOption[];
	variant: 'compact' | 'panel';
	disabled?: boolean;
	errorColor: string;
	errorText: string;
	successText?: string;
	onSubmitAction: (action: CrewRosterAction) => Promise<unknown> | unknown;
	onSuccess?: (feedbackMessage: string) => void;
	onFeedbackChange?: (feedback: { message: string; isError: boolean } | null) => void;
	resetKey?: string;
	/** Optional default taskId preselected on reset or when the selected task vanishes. */
	defaultTaskId?: string;
	/** Hide internal feedback banners when the parent renders feedback outside a collapsible form. */
	hideFeedback?: boolean;
	submitLabel?: string;
	taskSelectId?: string;
	taskSelectLabel?: string;
	taskSelectAriaLabel?: string;
	taskSelectHelpText?: string;
	notePlaceholder?: string;
	noteAriaLabel?: string;
	stampAriaLabel?: string;
	stampTestId?: string;
	taskSelectTestId?: string;
	noteInputTestId?: string;
	submitTestId?: string;
	errorTestId?: string;
	savedTestId?: string;
}

const STAMP_OPTIONS_COMPACT: Array<{ value: CrewKudosStamp; label: string }> = [
	{ value: 'MVP', label: 'MVP' },
	{ value: 'Needs Coffee', label: 'Needs Coffee' },
	{ value: 'On Watch', label: 'On Watch' },
	{ value: 'Promoted', label: 'Promoted' },
];

const STAMP_OPTIONS_PANEL: Array<{ value: CrewKudosStamp; label: string; shortLabel?: string }> = [
	{ value: 'MVP', label: 'MVP' },
	{ value: 'Needs Coffee', label: 'Needs Coffee', shortLabel: 'Coffee' },
	{ value: 'On Watch', label: 'On Watch', shortLabel: 'Watch' },
	{ value: 'Promoted', label: 'Promoted' },
];

export function CrewKudosAwardForm({
	theme,
	personaId,
	personaDisplayName,
	taskOptions,
	variant,
	disabled = false,
	errorColor,
	errorText,
	successText,
	onSubmitAction,
	onSuccess,
	onFeedbackChange,
	resetKey,
	defaultTaskId = '',
	hideFeedback = false,
	submitLabel = variant === 'panel' ? 'Award Stamp' : 'Save Kudos',
	taskSelectId = variant === 'panel' ? 'crew-kudos-task-select' : 'crew-dossier-kudos-task-select',
	taskSelectLabel = variant === 'panel'
		? 'Task / Work Awarded For (Crew self-learning signal)'
		: 'Task / Work Awarded For (reinforces persona memory & reward learning)',
	taskSelectAriaLabel = variant === 'panel'
		? 'Task or work this award is for'
		: 'Task or work awarded for',
	taskSelectHelpText,
	notePlaceholder,
	noteAriaLabel = variant === 'panel' ? 'Manager kudos sticky note' : 'Manager kudos note',
	stampAriaLabel = variant === 'panel' ? 'Manager Stamp' : 'Manager stamp',
	stampTestId,
	taskSelectTestId,
	noteInputTestId,
	submitTestId,
	errorTestId,
	savedTestId,
}: CrewKudosAwardFormProps) {
	const [stamp, setStamp] = useState<CrewKudosStamp>('MVP');
	const [taskId, setTaskId] = useState(defaultTaskId);
	const [note, setNote] = useState('');
	const [submitting, setSubmitting] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [savedMessage, setSavedMessage] = useState<string | null>(null);

	const instanceRef = useRef(0);
	const reqIdRef = useRef(0);
	const activePersonaRef = useRef<string | null>(personaId);
	activePersonaRef.current = personaId;

	const defaultTaskIdRef = useRef(defaultTaskId);
	defaultTaskIdRef.current = defaultTaskId;

	useEffect(() => {
		instanceRef.current += 1;
		setStamp('MVP');
		setTaskId(defaultTaskIdRef.current);
		setNote('');
		setSubmitting(false);
		setErrorMessage(null);
		setSavedMessage(null);
		onFeedbackChange?.(null);
	}, [personaId, resetKey]);

	useEffect(() => {
		if (!defaultTaskId) return;
		setTaskId((prev) =>
			prev && taskOptions.some((o) => o.taskId === prev) ? prev : defaultTaskId
		);
	}, [defaultTaskId, taskOptions]);

	const handleSubmit = async () => {
		if (disabled || !personaId || submitting) return;
		const trimmed = note.trim().slice(0, MAX_COMMENDATION_CHARS);
		if (!trimmed) return;
		const picked = taskOptions.find((o) => o.taskId === taskId) ?? null;
		const submitInstance = instanceRef.current;
		const submitReqId = ++reqIdRef.current;
		const submitPersonaId = personaId;
		const submitPersonaName = personaDisplayName;
		const submitStamp = stamp;
		const isCurrent = () =>
			instanceRef.current === submitInstance &&
			reqIdRef.current === submitReqId &&
			activePersonaRef.current === submitPersonaId;

		setSubmitting(true);
		setErrorMessage(null);
		setSavedMessage(null);
		onFeedbackChange?.(null);

		try {
			const res = await onSubmitAction({
				action: 'kudos',
				personaId: submitPersonaId,
				note: trimmed,
				stamp: submitStamp,
				...(picked
					? {
							taskId: picked.taskId,
							taskTitle: picked.title,
							workspaceHash: picked.workspaceHash,
						}
					: {}),
			});
			if (!isCurrent()) return;

			const isExplicitFailure =
				res === null ||
				res === false ||
				(typeof res === 'object' &&
					res !== null &&
					(('ok' in res && (res as { ok?: unknown }).ok === false) ||
						('error' in res && Boolean((res as { error?: unknown }).error))));
			if (isExplicitFailure) {
				const errMsg =
					res && typeof res === 'object' && 'error' in res && typeof res.error === 'string'
						? res.error
						: (useCrewStore.getState().error ?? 'Could not save award. Please try again.');
				const formatted = `Award not saved: ${sanitizeBoardDisplayText(errMsg)}`;
				setErrorMessage(formatted);
				onFeedbackChange?.({ message: formatted, isError: true });
				return;
			}

			const receipt =
				res && typeof res === 'object' && 'lastRewardReinforcement' in res
					? (res as { lastRewardReinforcement?: { detail?: string } | null })
							.lastRewardReinforcement
					: null;
			const taskSuffix = picked ? ` for "${sanitizeBoardDisplayText(picked.title)}"` : '';
			const learnSuffix = receipt?.detail ? ` - ${receipt.detail}` : '';
			const okMessage =
				variant === 'panel'
					? `Awarded "${submitStamp}" kudos (Non-VV) to ${submitPersonaName}${taskSuffix}${learnSuffix}.`
					: `Award saved${taskSuffix}${learnSuffix}.`;
			setNote('');
			setSavedMessage(okMessage);
			onFeedbackChange?.({ message: okMessage, isError: false });
			onSuccess?.(okMessage);
		} catch (err) {
			if (!isCurrent()) return;
			const errMsg = err instanceof Error ? err.message : 'Could not save award. Please try again.';
			const formatted = `Award not saved: ${sanitizeBoardDisplayText(errMsg)}`;
			setErrorMessage(formatted);
			onFeedbackChange?.({ message: formatted, isError: true });
		} finally {
			if (isCurrent()) {
				setSubmitting(false);
			}
		}
	};

	const inputBg = variant === 'panel' ? theme.colors.bgMain : theme.colors.bgSidebar;
	const resolvedPlaceholder =
		notePlaceholder ??
		(variant === 'panel'
			? personaId
				? `Sticky note for ${personaDisplayName} (never alters VV)...`
				: 'Sticky note...'
			: 'Short non-VV appreciation note...');

	return (
		<>
			<SegmentedControl<CrewKudosStamp>
				value={stamp}
				onChange={setStamp}
				theme={theme}
				ariaLabel={stampAriaLabel}
				testId={stampTestId}
				options={variant === 'panel' ? STAMP_OPTIONS_PANEL : STAMP_OPTIONS_COMPACT}
			/>

			<div className="space-y-1">
				<label
					htmlFor={taskSelectId}
					className={variant === 'panel' ? 'block text-2xs font-medium' : 'block text-2xs'}
					style={{ color: theme.colors.textDim }}
				>
					{taskSelectLabel}
				</label>
				<select
					id={taskSelectId}
					value={taskId}
					onChange={(e) => setTaskId(e.target.value)}
					aria-label={taskSelectAriaLabel}
					className="w-full rounded border px-2 py-1.5 text-xs"
					style={{
						backgroundColor: inputBg,
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
					data-testid={taskSelectTestId}
				>
					<option value="">General feedback (no specific task)</option>
					{taskOptions.map((opt) => (
						<option key={opt.taskId} value={opt.taskId}>
							{opt.label}
						</option>
					))}
				</select>
				{taskSelectHelpText && (
					<p className="text-2xs" style={{ color: theme.colors.textDim }}>
						{taskSelectHelpText}
					</p>
				)}
			</div>

			{variant === 'panel' ? (
				<>
					<textarea
						rows={2}
						value={note}
						maxLength={MAX_COMMENDATION_CHARS}
						onChange={(e) => setNote(e.target.value)}
						placeholder={resolvedPlaceholder}
						aria-label={noteAriaLabel}
						className="w-full rounded border px-2.5 py-1.5 text-xs resize-none"
						style={{
							backgroundColor: inputBg,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid={noteInputTestId}
					/>
					<div className="flex items-center justify-between gap-2">
						<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
							{note.length}/{MAX_COMMENDATION_CHARS}
						</span>
						<button
							type="button"
							onClick={() => void handleSubmit()}
							disabled={!note.trim() || submitting || disabled}
							className="inline-flex items-center gap-1 px-3 py-1.5 rounded text-xs font-medium disabled:opacity-40"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
							data-testid={submitTestId}
						>
							<Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
							{submitting ? 'Saving...' : submitLabel}
						</button>
					</div>
				</>
			) : (
				<div className="flex items-center gap-2">
					<input
						type="text"
						value={note}
						maxLength={MAX_COMMENDATION_CHARS}
						onChange={(e) => setNote(e.target.value)}
						placeholder={resolvedPlaceholder}
						aria-label={noteAriaLabel}
						className="flex-1 px-2.5 py-1.5 rounded border text-xs"
						style={{
							backgroundColor: inputBg,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid={noteInputTestId}
					/>
					<button
						type="button"
						onClick={() => void handleSubmit()}
						disabled={!note.trim() || submitting || disabled}
						className="px-3 py-1.5 rounded text-xs font-medium disabled:opacity-40"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
						data-testid={submitTestId}
					>
						{submitting ? 'Saving...' : submitLabel}
					</button>
				</div>
			)}

			{!hideFeedback && errorMessage && (
				<div
					className={variant === 'panel' ? 'text-2xs' : 'text-2xs px-2.5 py-1 rounded border'}
					style={{
						...(variant === 'panel'
							? {}
							: { backgroundColor: theme.colors.bgMain, borderColor: errorColor }),
						color: errorText,
					}}
					role="alert"
					data-testid={errorTestId}
				>
					{errorMessage}
				</div>
			)}

			{!hideFeedback && savedMessage && (
				<div
					className={variant === 'panel' ? 'text-2xs' : 'text-2xs px-2.5 py-1 rounded border'}
					style={{
						...(variant === 'panel'
							? {}
							: { backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }),
						color: successText ?? theme.colors.textDim,
					}}
					role="status"
					data-testid={savedTestId}
				>
					{savedMessage}
				</div>
			)}
		</>
	);
}
