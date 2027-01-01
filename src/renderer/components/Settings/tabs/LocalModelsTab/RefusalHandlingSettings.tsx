import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { GripVertical, Plus, ShieldAlert, X } from 'lucide-react';
import {
	refusalListProblem,
	SESSION_PROVIDER_SLOT,
	withRefusalModels,
	type ModelMapSlot,
} from '../../../../../shared/local-models/model-map';
import { moveItem } from '../../../../../shared/moveItem';
import {
	asDeclinedStepMode,
	asRefusalContextMode,
	type DeclinedStepMode,
	type RefusalContextMode,
} from '../../../../../shared/refusalSideStep';
import type { LocalModelEndpointsState, LocalModelsState } from '../../../../hooks/localModels';
import { useDragReorder } from '../../../../hooks/ui/useDragReorder';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { Theme } from '../../../../types';
import { DropIndicator } from '../../../ui/DropIndicator';
import { GhostIconButton } from '../../../ui/GhostIconButton';
import { ToggleSettingRow } from '../../primitives/ToggleSettingRow';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import { SectionCard } from '../DisplayTab/components/SectionCard';
import { CardButton } from './CardButton';
import { CardWarning, SOURCE_COLUMN_CLASS } from './CardParts';
import { ModelSlotField, useDetectedProviders } from './ModelSlotField';

export interface RefusalHandlingSettingsProps {
	theme: Theme;
	models: LocalModelsState;
	endpoints: LocalModelEndpointsState;
}

/**
 * Refusal handling: whether a refused message is asked again
 * (`refusalSideStepEnabled`), the Refusal models it goes to in order
 * (`modelMap.refusal`, also `maestro-cli models refusal`), what they get
 * (`refusalSideStepContext`), and what happens to one step a finished reply declined
 * (`refusalDeclinedStep`).
 */
export function RefusalHandlingSettings({
	theme,
	models,
	endpoints,
}: RefusalHandlingSettingsProps) {
	const enabled = useSettingsStore((s) => s.refusalSideStepEnabled);
	const setEnabled = useSettingsStore((s) => s.setRefusalSideStepEnabled);
	const contextMode = useSettingsStore((s) => s.refusalSideStepContext);
	const setContextMode = useSettingsStore((s) => s.setRefusalSideStepContext);
	const declinedMode = useSettingsStore((s) => s.refusalDeclinedStep);
	const setDeclinedMode = useSettingsStore((s) => s.setRefusalDeclinedStep);
	const hasModel = useSettingsStore((s) => s.modelMap.refusal.length > 0);

	return (
		<div data-setting-id="local-models-refusal-side-step">
			<SettingsSectionHeading
				icon={ShieldAlert}
				description="When a model refuses, ask these models in order. A Claude Code tab then stays on the one that took the message."
			>
				Refusal handling
			</SettingsSectionHeading>
			<SectionCard theme={theme} divided>
				<ToggleSettingRow
					theme={theme}
					title="Side-step refusals"
					titleClassName="text-sm font-medium"
					description="Deletes a refused chat message and its refusal, then asks the same thing again. Auto Run, Cue, consults, group chats and maestro-cli run the refused turn again. Works with Claude Code."
					checked={enabled}
					onChange={setEnabled}
					ariaLabel="Side-step refusals"
				/>
				<RefusalModelList theme={theme} models={models} endpoints={endpoints} />
				{enabled && (
					<ChoiceRow<RefusalContextMode>
						theme={theme}
						id="refusal-handling-context"
						label="What the models get"
						description="The relevant part is a short excerpt with passwords, card data and share links removed. The whole conversation goes as it is."
						value={contextMode}
						onChange={(value) => setContextMode(asRefusalContextMode(value))}
						choices={{ auto: 'Whole conversation if it fits', relevant: 'Relevant part only' }}
					/>
				)}
				{enabled && (
					<ChoiceRow<DeclinedStepMode>
						theme={theme}
						id="refusal-handling-declined"
						label="When a reply declines one step"
						description="Offer it on a card, or ask a Refusal model at once. At once includes payments, with the agent's own tools and permissions. A step your request does not ask for, or one with a newer message after it, stays on the card."
						value={declinedMode}
						onChange={(value) => setDeclinedMode(asDeclinedStepMode(value))}
						choices={{ offer: 'Offer it on a card', ask: 'Ask at once' }}
					/>
				)}
				{enabled && !hasModel && (
					<CardWarning theme={theme}>Nothing happens until you add a Refusal model.</CardWarning>
				)}
			</SectionCard>
		</div>
	);
}

interface ChoiceRowProps<Value extends string> {
	theme: Theme;
	id: string;
	label: string;
	description: ReactNode;
	value: Value;
	onChange: (value: string) => void;
	choices: Record<Value, string>;
}

function ChoiceRow<Value extends string>({
	theme,
	id,
	label,
	description,
	value,
	onChange,
	choices,
}: ChoiceRowProps<Value>) {
	return (
		<div className="flex items-start justify-between gap-3">
			<div className="min-w-0">
				<label
					htmlFor={id}
					className="text-sm font-medium block"
					style={{ color: theme.colors.textMain }}
				>
					{label}
				</label>
				<p className="text-xs opacity-70 mt-0.5">{description}</p>
			</div>
			<select
				id={id}
				value={value}
				onChange={(e) => onChange(e.target.value)}
				className={`${SOURCE_COLUMN_CLASS} p-1.5 rounded border bg-transparent outline-none text-xs`}
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
			>
				{(Object.entries(choices) as [Value, string][]).map(([choice, text]) => (
					<option key={choice} value={choice}>
						{text}
					</option>
				))}
			</select>
		</div>
	);
}

/**
 * A row whose choice is not in the list: a new row without a model, or a choice another
 * row already has. Tied to the list it was made on, so a change from elsewhere drops it.
 */
interface DraftRow {
	saved: readonly ModelMapSlot[];
	index: number;
	slot: ModelMapSlot;
	problem?: string;
}

/** The Refusal models, in the order they are asked. */
function RefusalModelList({ theme, models, endpoints }: RefusalHandlingSettingsProps) {
	const modelMap = useSettingsStore((s) => s.modelMap);
	const setModelMap = useSettingsStore((s) => s.setModelMap);
	const providers = useDetectedProviders();
	const saved = modelMap.refusal;
	const [stored, setDraft] = useState<DraftRow | null>(null);
	const draft = stored?.saved === saved ? stored : null;

	const rows = [...saved];
	if (draft) rows[draft.index] = draft.slot;

	const save = useCallback(
		(next: readonly ModelMapSlot[]) => {
			setDraft(null);
			setModelMap(withRefusalModels(modelMap, next));
		},
		[modelMap, setModelMap]
	);

	function change(index: number, slot: ModelMapSlot) {
		const problem = refusalListProblem(
			slot,
			saved.filter((_, other) => other !== index)
		);
		if (problem) {
			setDraft({ saved, index, slot, problem });
			return;
		}
		const next = [...saved];
		next[index] = slot;
		save(next);
	}

	function remove(index: number) {
		if (index === saved.length) setDraft(null);
		else save(saved.filter((_, other) => other !== index));
	}

	// The list holds no model twice, but a row keeps its place while its model is edited,
	// so a row is known by its position.
	const ids = useMemo(() => saved.map((_, index) => String(index)), [saved]);
	const onMove = useCallback(
		(id: string, toIndex: number) => save(moveItem(saved, Number(id), toIndex)),
		[save, saved]
	);
	const drag = useDragReorder({ ids, onMove });

	return (
		<div className="space-y-2" data-testid="refusal-models">
			<div className="flex items-baseline justify-between gap-3">
				<span className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
					Refusal models
				</span>
				{saved.length > 1 && <span className="text-xs opacity-55">Drag to change the order</span>}
			</div>
			{rows.map((slot, index) => {
				const isSaved = index < saved.length;
				const position = index + 1;
				return (
					<div
						key={index}
						className="relative space-y-1.5"
						data-testid={`refusal-model-${position}`}
						style={{ opacity: drag.draggedId === String(index) ? 0.5 : 1 }}
						onDragOver={isSaved ? (e) => drag.handleDragOver(e, String(index), index) : undefined}
						onDragLeave={drag.handleDragLeave}
						onDrop={drag.handleDrop}
					>
						{drag.dropTargetIndex === index && <DropIndicator theme={theme} position="top" />}
						<ModelSlotField
							theme={theme}
							selectId={`refusal-model-${position}-select`}
							label={`Refusal model ${position}`}
							role="agent"
							slot={slot}
							onChange={(next) => change(index, next)}
							unset={{ label: 'Choose a provider or source', selectable: false }}
							providers={providers}
							models={models}
							endpoints={endpoints}
							missingAgentEffect="Refused messages skip it until you pick another."
							pickersClassName="flex-1 min-w-0 grid grid-cols-2 items-start gap-2"
							leading={
								<div className="flex items-center gap-2 pt-1.5 flex-shrink-0">
									<span
										draggable={isSaved && saved.length > 1}
										onDragStart={(e) => drag.handleDragStart(e, String(index))}
										onDrag={drag.handleDrag}
										onDragEnd={drag.handleDragEnd}
										className={
											isSaved && saved.length > 1
												? 'cursor-grab active:cursor-grabbing'
												: 'invisible'
										}
										title="Drag to change the order"
										data-testid={`refusal-model-${position}-grip`}
									>
										<GripVertical className="w-4 h-4" style={{ color: theme.colors.textDim }} />
									</span>
									<label
										htmlFor={`refusal-model-${position}-select`}
										className="text-xs tabular-nums opacity-70"
									>
										{position}
									</label>
								</div>
							}
							trailing={
								<GhostIconButton
									onClick={() => remove(index)}
									title="Remove"
									ariaLabel={`Remove Refusal model ${position}`}
									color={theme.colors.textDim}
								>
									<X className="w-3.5 h-3.5" />
								</GhostIconButton>
							}
						/>
						{draft?.index === index && draft.problem && (
							<p className="text-xs" style={{ color: theme.colors.error }}>
								{draft.problem}
							</p>
						)}
						{index === saved.length - 1 && drag.dropTargetIndex === saved.length && (
							<DropIndicator theme={theme} position="bottom" />
						)}
					</div>
				);
			})}
			<CardButton
				theme={theme}
				icon={Plus}
				label="Add model"
				onClick={() => setDraft({ saved, index: saved.length, slot: SESSION_PROVIDER_SLOT })}
				disabled={draft !== null}
			/>
		</div>
	);
}
