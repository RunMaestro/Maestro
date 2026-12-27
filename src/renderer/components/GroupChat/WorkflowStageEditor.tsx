import { useEffect, useMemo, useRef, useState } from 'react';
import {
	MAX_AUTO_TEXTAREA_HEIGHT,
	draftFromStage,
	draftProblem,
	draftToFields,
	isDraftChanged,
	type WorkflowStageDraft,
} from './workflowStageDraft';
import { normalizeMentionName } from '../../../shared/group-chat-types';
import type {
	GroupChatWorkflowStage,
	GroupChatWorkflowStageFields,
} from '../../../shared/group-chat-workflow-types';
import { useAutosizeTextarea } from '../../hooks/ui/useAutosizeTextarea';
import { useModalStore } from '../../stores/modalStore';
import type { Theme } from '../../types';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { isImeComposing } from '../../utils/ime';
import { FormInput } from '../ui/FormInput';
import { SegmentedControl } from '../ui/SegmentedControl';

const LABEL_CLASS = 'block text-xs font-bold opacity-70 uppercase mb-2';

const MODE_OPTIONS = [
	{ value: 'serial', label: 'One at a time' },
	{ value: 'parallel', label: 'All together' },
] as const;

interface StageTextareaProps {
	theme: Theme;
	id: string;
	label: string;
	value: string;
	placeholder: string;
	onChange: (value: string) => void;
}

function StageTextarea({ theme, id, label, value, placeholder, onChange }: StageTextareaProps) {
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	useAutosizeTextarea({ textareaRef, value, maxHeight: MAX_AUTO_TEXTAREA_HEIGHT });
	return (
		<div>
			<label htmlFor={id} className={LABEL_CLASS} style={{ color: theme.colors.textMain }}>
				{label}
			</label>
			<textarea
				ref={textareaRef}
				id={id}
				rows={2}
				value={value}
				placeholder={placeholder}
				onChange={(event) => onChange(event.target.value)}
				className="block w-full resize-none rounded border bg-transparent p-3 text-sm outline-none"
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
			/>
		</div>
	);
}

export interface WorkflowStageEditorProps {
	theme: Theme;
	/** The stage being changed, or null for a new one. */
	stage: GroupChatWorkflowStage | null;
	/** Names of the chat's participants. */
	participants: readonly string[];
	/** Save the changed fields. Resolves to why they were refused, or null once saved. */
	onSave: (fields: Partial<GroupChatWorkflowStageFields>) => Promise<string | null>;
	onClose: () => void;
}

/** The form that changes one workflow stage that has not started, or writes a new one. */
export function WorkflowStageEditor({
	theme,
	stage,
	participants,
	onSave,
	onClose,
}: WorkflowStageEditorProps): JSX.Element {
	// What the form opened with. Only fields that differ from it are sent, so a change another
	// client made to the rest of the stage in the meantime survives.
	const [initial] = useState<WorkflowStageDraft>(() => draftFromStage(stage));
	const [draft, setDraft] = useState(initial);
	const [saving, setSaving] = useState(false);
	const [refusal, setRefusal] = useState<string | null>(null);
	const formRef = useRef<HTMLDivElement>(null);
	const idPrefix = `workflow-stage-${stage?.id ?? 'new'}`;

	// The form opens under its row, often past the bottom of the scrolling list.
	useEffect(() => {
		formRef.current?.scrollIntoView({ block: 'nearest' });
	}, []);

	const change = (patch: Partial<WorkflowStageDraft>) =>
		setDraft((prev) => ({ ...prev, ...patch }));
	const changed = isDraftChanged(initial, draft);
	const problem = draftProblem(draft);

	// The chat's participants, plus any agent the stage already names.
	const agentNames = useMemo(
		() => [...new Set([...participants.map(normalizeMentionName), ...initial.agents])],
		[participants, initial.agents]
	);

	const toggleAgent = (name: string) => {
		if (draft.autoRun) return change({ agents: [name] });
		change({
			agents: draft.agents.includes(name)
				? draft.agents.filter((agent) => agent !== name)
				: [...draft.agents, name],
		});
	};

	const save = async () => {
		if (saving || !changed || problem) return;
		setSaving(true);
		setRefusal(null);
		const error = await onSave(draftToFields(draft, stage ? initial : null));
		setSaving(false);
		if (error) setRefusal(error);
		else onClose();
	};

	const requestClose = () => {
		if (!changed) return onClose();
		useModalStore.getState().openModal('confirm', {
			title: 'Discard Changes',
			message: `Discard your changes to ${draft.name.trim() || 'this stage'}?`,
			destructive: true,
			onConfirm: onClose,
		});
	};

	const handleKeyDown = (event: React.KeyboardEvent) => {
		if (isImeComposing(event)) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			requestClose();
		} else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			event.stopPropagation();
			void save();
		}
	};

	return (
		<div
			ref={formRef}
			className="flex select-text flex-col gap-3 px-3 pb-3 pt-2"
			onKeyDown={handleKeyDown}
			data-testid="workflow-stage-editor"
		>
			<FormInput
				theme={theme}
				label="Name"
				id={`${idPrefix}-name`}
				value={draft.name}
				onChange={(name) => change({ name })}
				placeholder="Build prototypes"
				className="text-sm"
				autoFocus
			/>

			<div>
				<span className={LABEL_CLASS} style={{ color: theme.colors.textMain }}>
					{draft.autoRun ? 'Auto Run agent' : 'Agents'}
				</span>
				<div className="flex flex-wrap items-center gap-2" role="group" aria-label="Stage agents">
					{agentNames.map((name) => {
						const selected = draft.agents.includes(name);
						return (
							<button
								key={name}
								type="button"
								aria-pressed={selected}
								onClick={() => toggleAgent(name)}
								className="max-w-full truncate whitespace-nowrap rounded border px-2 py-1 text-xs transition-opacity hover:opacity-80"
								style={{
									borderColor: selected ? theme.colors.accent : theme.colors.border,
									backgroundColor: selected ? `${theme.colors.accent}20` : 'transparent',
									color: selected ? theme.colors.accent : theme.colors.textDim,
								}}
							>
								@{name}
							</button>
						);
					})}
					{!draft.autoRun && draft.agents.length > 1 && (
						<SegmentedControl
							theme={theme}
							value={draft.mode}
							onChange={(mode) => change({ mode })}
							options={MODE_OPTIONS}
							ariaLabel="How the agents work"
							testId="workflow-stage-mode"
						/>
					)}
				</div>
			</div>

			{draft.autoRun && (
				<FormInput
					theme={theme}
					label="Auto Run document"
					id={`${idPrefix}-file`}
					value={draft.filename}
					onChange={(filename) => change({ filename })}
					placeholder="Every document in the agent's Auto Run folder"
					className="text-sm"
				/>
			)}

			<StageTextarea
				theme={theme}
				id={`${idPrefix}-instruction`}
				label="Instruction"
				value={draft.instruction}
				placeholder="What the agents do in this stage"
				onChange={(instruction) => change({ instruction })}
			/>
			<StageTextarea
				theme={theme}
				id={`${idPrefix}-expects`}
				label="Expected output"
				value={draft.expects}
				placeholder="Optional: what the next stage receives"
				onChange={(expects) => change({ expects })}
			/>

			<div className="flex items-center gap-2">
				<p
					className="min-w-0 flex-1 text-xs"
					role={refusal ? 'alert' : undefined}
					style={{ color: refusal ? theme.colors.error : theme.colors.textDim }}
				>
					{refusal ?? (changed ? problem : null)}
				</p>
				<button
					type="button"
					onClick={onClose}
					className="shrink-0 whitespace-nowrap rounded border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-80"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
				>
					Cancel
				</button>
				<button
					type="button"
					onClick={() => void save()}
					disabled={saving || !changed || problem !== null}
					title={formatShortcutKeys(['Meta', 'Enter'])}
					className="shrink-0 whitespace-nowrap rounded border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
					style={{
						backgroundColor: theme.colors.accent,
						borderColor: theme.colors.accent,
						color: theme.colors.accentForeground,
					}}
				>
					{stage ? 'Save' : 'Add'}
				</button>
			</div>
		</div>
	);
}
