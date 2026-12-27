import { useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react';
import {
	MAX_WORKFLOW_STAGES,
	type GroupChatWorkflowRun,
	type GroupChatWorkflowStage,
	type GroupChatWorkflowStageEdit,
	type GroupChatWorkflowStageStatus,
} from '../../../shared/group-chat-workflow-types';
import {
	firstEditableStageIndex,
	isStageEditable,
} from '../../../shared/maestro-lib/groupchat/workflow/stage-edit';
import { useModalStore } from '../../stores/modalStore';
import type { Theme } from '../../types';
import { Markdown } from '../Markdown';
import { GhostIconButton } from '../ui/GhostIconButton';
import { WorkflowStageEditor } from './WorkflowStageEditor';

/** The color each stage status is drawn in, on the strip's dots and in the list. */
export function workflowStageStatusColor(
	theme: Theme,
	status: GroupChatWorkflowStageStatus
): string {
	switch (status) {
		case 'complete':
			return theme.colors.success;
		case 'running':
			return theme.colors.warning;
		case 'failed':
			return theme.colors.error;
		default:
			return theme.colors.textDim;
	}
}

function stageAssignees(stage: GroupChatWorkflowStage): string {
	if (stage.autoRun) {
		const { participantName, filename } = stage.autoRun;
		return `Auto Run @${participantName}${filename ? ` (${filename})` : ''}`;
	}
	return stage.agents.map((agent) => `@${agent}`).join(', ');
}

interface StageTextProps {
	theme: Theme;
	label: string;
	text: string;
}

function StageText({ theme, label, text }: StageTextProps) {
	return (
		<div>
			<div className="mb-1 text-xs font-bold uppercase opacity-70">{label}</div>
			<Markdown content={text} theme={theme} preset="chat" className="text-xs" />
		</div>
	);
}

export interface WorkflowStageListProps {
	theme: Theme;
	run: GroupChatWorkflowRun;
	/** Names of the chat's participants. */
	participants: readonly string[];
	/** Send one stage edit. Resolves to why it was refused, or null once it is saved. */
	onEdit: (edit: GroupChatWorkflowStageEdit) => Promise<string | null>;
	/** Say why a move or a removal was refused: those have no form to show it in. */
	onRefused: (error: string) => void;
}

/**
 * Every stage of a workflow run: click one to read it. A stage that has not started can also be
 * edited, moved, or removed, and new ones added, until the run ends.
 */
export function WorkflowStageList({
	theme,
	run,
	participants,
	onEdit,
	onRefused,
}: WorkflowStageListProps): JSX.Element {
	const { stages, runId } = run.plan;
	const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
	const [editingId, setEditingId] = useState<string | null>(null);
	const [adding, setAdding] = useState(false);
	const [busy, setBusy] = useState(false);
	const firstEditable = firstEditableStageIndex(run);

	const toggleOpen = (id: string) =>
		setOpenIds((prev) => {
			const next = new Set(prev);
			if (!next.delete(id)) next.add(id);
			return next;
		});

	const send = async (edit: GroupChatWorkflowStageEdit) => {
		if (busy) return;
		setBusy(true);
		const error = await onEdit(edit);
		setBusy(false);
		if (error) onRefused(error);
	};

	const requestRemove = (stage: GroupChatWorkflowStage) =>
		useModalStore.getState().openModal('confirm', {
			title: 'Remove Stage',
			message: `Remove "${stage.name}" from the workflow?`,
			destructive: true,
			onConfirm: () => void send({ op: 'remove', runId, stageId: stage.id }),
		});

	return (
		<div
			className="max-h-[45vh] overflow-y-auto border-t px-4 py-2"
			style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
			data-testid="workflow-stage-list"
		>
			<ol className="flex flex-col gap-1">
				{stages.map((stage, index) => {
					const status = run.stageStatuses[stage.id] ?? 'pending';
					const editable = isStageEditable(run, index);
					const open = openIds.has(stage.id);
					const summary = run.handoffs.find((handoff) => handoff.stageId === stage.id)?.summary;
					return (
						<li
							key={stage.id}
							className="rounded border"
							style={{ borderColor: theme.colors.border }}
							data-testid={`workflow-stage-row-${stage.id}`}
							data-status={status}
						>
							<div className="flex items-center gap-1 pr-2">
								<button
									type="button"
									onClick={() => toggleOpen(stage.id)}
									aria-expanded={open}
									className="flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap px-3 py-1.5 text-left text-sm"
								>
									<span
										className="h-2 w-2 shrink-0 rounded-full"
										style={{ backgroundColor: workflowStageStatusColor(theme, status) }}
									/>
									<span className="shrink-0" style={{ color: theme.colors.textDim }}>
										{index + 1}.
									</span>
									<span className="min-w-0 truncate font-medium">{stage.name}</span>
									<span
										className="min-w-0 flex-1 truncate text-xs"
										style={{ color: theme.colors.textDim }}
										title={stageAssignees(stage)}
									>
										{stageAssignees(stage)}
									</span>
									<span
										className="shrink-0 text-xs"
										style={{ color: workflowStageStatusColor(theme, status) }}
									>
										{status}
									</span>
								</button>
								{editable && editingId !== stage.id && (
									<div className="flex shrink-0 items-center">
										<GhostIconButton
											onClick={() =>
												void send({ op: 'move', runId, stageId: stage.id, index: index - 1 })
											}
											disabled={busy || index === firstEditable}
											ariaLabel={`Move ${stage.name} up`}
											title="Move up"
											color={theme.colors.textDim}
										>
											<ArrowUp className="h-3.5 w-3.5" />
										</GhostIconButton>
										<GhostIconButton
											onClick={() =>
												void send({ op: 'move', runId, stageId: stage.id, index: index + 1 })
											}
											disabled={busy || index === stages.length - 1}
											ariaLabel={`Move ${stage.name} down`}
											title="Move down"
											color={theme.colors.textDim}
										>
											<ArrowDown className="h-3.5 w-3.5" />
										</GhostIconButton>
										<GhostIconButton
											onClick={() => setEditingId(stage.id)}
											ariaLabel={`Edit ${stage.name}`}
											title="Edit stage"
											color={theme.colors.textDim}
										>
											<Pencil className="h-3.5 w-3.5" />
										</GhostIconButton>
										<GhostIconButton
											onClick={() => requestRemove(stage)}
											disabled={busy || stages.length === 1}
											ariaLabel={`Remove ${stage.name}`}
											title="Remove stage"
											color={theme.colors.textDim}
										>
											<Trash2 className="h-3.5 w-3.5" />
										</GhostIconButton>
									</div>
								)}
							</div>
							{/* An open form stays open when its stage starts, so what was typed is not lost. */}
							{editingId === stage.id ? (
								<WorkflowStageEditor
									theme={theme}
									stage={stage}
									participants={participants}
									onSave={(changes) => onEdit({ op: 'update', runId, stageId: stage.id, changes })}
									onClose={() => setEditingId(null)}
								/>
							) : (
								open && (
									<div className="flex select-text flex-col gap-3 px-3 pb-3 pt-1">
										<StageText theme={theme} label="Instruction" text={stage.instruction} />
										{stage.expects && (
											<StageText theme={theme} label="Expected output" text={stage.expects} />
										)}
										{summary && <StageText theme={theme} label="Result" text={summary} />}
									</div>
								)
							)}
						</li>
					);
				})}
			</ol>
			{adding ? (
				<div className="mt-1 rounded border" style={{ borderColor: theme.colors.border }}>
					<WorkflowStageEditor
						theme={theme}
						stage={null}
						participants={participants}
						onSave={(stage) => onEdit({ op: 'add', runId, stage })}
						onClose={() => setAdding(false)}
					/>
				</div>
			) : (
				firstEditable !== null &&
				stages.length < MAX_WORKFLOW_STAGES && (
					<button
						type="button"
						onClick={() => setAdding(true)}
						className="mt-2 inline-flex items-center gap-1.5 whitespace-nowrap rounded border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-80"
						style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
					>
						<Plus className="h-3.5 w-3.5" />
						Add stage
					</button>
				)
			)}
		</div>
	);
}
