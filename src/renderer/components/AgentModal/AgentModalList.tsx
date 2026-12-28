/**
 * Every agent modal there is to go back to: the open ones (waiting or set
 * aside), then the ones that ended in the last day. Picking an ended one brings
 * it back as it was. Reached from Quick Actions, the hamburger menu, the
 * hotkey, and `maestro-cli open agent-modals`.
 */

import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { Bot } from 'lucide-react';
import type { Theme } from '../../types';
import type { AgentModalRecord, AgentModalSummary } from '../../../shared/agentModal';
import { formatRelativeTime } from '../../../shared/formatters';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useListNavigation } from '../../hooks/keyboard/useListNavigation';
import { useScrollIntoView } from '../../hooks/ui/useScrollIntoView';
import { reopenAgentModal } from '../../services/agentModals';
import { useAgentModalStore } from '../../stores/agentModalStore';
import { EmptyStatePlaceholder, MiniBadge, Modal } from '../ui';
import { SectionHeader } from '../ui/SectionHeader';
import { useOwnsAgentModal } from './useOwnsAgentModal';

type ListedModal = AgentModalRecord | AgentModalSummary;

interface AgentModalListProps {
	theme: Theme;
	onClose: () => void;
}

/** The ended modals of this window, read again after every change. Null until the first read. */
function useRecentAgentModals(): { recent: AgentModalSummary[] | null; error: string | null } {
	// A new list arrives with every change, a modal that just ended included.
	const open = useAgentModalStore((s) => s.modals);
	const owns = useOwnsAgentModal();
	const [recent, setRecent] = useState<AgentModalSummary[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		let cancelled = false;
		window.maestro.agentModals.recent().then(
			(modals) => {
				if (cancelled) return;
				setRecent(modals.filter(owns));
				setError(null);
			},
			(reason: unknown) => {
				if (!cancelled) setError(ipcErrorMessage(reason));
			}
		);
		return () => {
			cancelled = true;
		};
	}, [open, owns]);
	return { recent, error };
}

export function AgentModalList({ theme, onClose }: AgentModalListProps) {
	const { colors } = theme;
	const open = useAgentModalStore((s) => s.modals);
	const activeId = useAgentModalStore((s) => s.activeId);
	const shownIds = useAgentModalStore((s) => s.shownIds);
	const show = useAgentModalStore((s) => s.show);
	const { recent, error } = useRecentAgentModals();
	const listRef = useRef<HTMLDivElement>(null);
	const listId = useId();
	const reopening = useRef(false);

	// One reopened a moment ago can be in both until the next read.
	const ended = (recent ?? []).filter(({ id }) => !open.some((modal) => modal.id === id));
	const rows: ListedModal[] = [...open, ...ended];

	const pick = async ({ id, status }: ListedModal) => {
		if (status === 'open') {
			show(id);
			onClose();
			return;
		}
		if (reopening.current) return;
		reopening.current = true;
		if (await reopenAgentModal(id)) onClose();
		reopening.current = false;
	};

	const { selectedIndex, setSelectedIndex, handleKeyDown } = useListNavigation({
		listLength: rows.length,
		onSelect: (index) => void pick(rows[index]),
		enablePageNavigation: true,
	});
	const rowRefs = useScrollIntoView(true, selectedIndex, rows.length, 'auto');

	const stateOf = (modal: ListedModal): { label: string; color: string } => {
		switch (modal.status) {
			case 'open':
				if (modal.id === activeId) return { label: 'On screen', color: colors.accent };
				return shownIds.includes(modal.id)
					? { label: 'Set aside', color: colors.warning }
					: { label: 'Waiting', color: colors.accent };
			case 'submitted':
				return 'asks' in modal && !modal.asks
					? { label: 'Read', color: colors.textDim }
					: { label: 'Answered', color: colors.success };
			case 'dismissed':
				return { label: 'Dismissed', color: colors.textDim };
			case 'closed':
				return { label: 'Closed by agent', color: colors.textDim };
		}
	};

	return (
		<Modal
			theme={theme}
			title="Agent Modals"
			headerIcon={<Bot className="w-4 h-4" style={{ color: colors.accent }} />}
			priority={MODAL_PRIORITIES.AGENT_MODAL_LIST}
			onClose={onClose}
			initialFocusRef={listRef}
			width={560}
			resizeKey="agent-modal-list"
			fitContentHeight
			contentClassName="flex-1 min-h-0 overflow-y-auto p-2"
			testId="agent-modal-list"
		>
			<div
				ref={listRef}
				role="listbox"
				aria-label="Agent modals"
				aria-activedescendant={rows.length > 0 ? `${listId}-${selectedIndex}` : undefined}
				tabIndex={0}
				className="select-none outline-none"
				onKeyDown={handleKeyDown}
			>
				{rows.map((modal, index) => {
					const { label, color } = stateOf(modal);
					const selected = index === selectedIndex;
					const at = modal.status === 'open' ? modal.createdAt : modal.settledAt;
					return (
						<Fragment key={modal.id}>
							{index === 0 && open.length > 0 && (
								<SectionHeader label="OPEN" color={colors.accent} padding="px-3 pt-2 pb-1" />
							)}
							{index === open.length && (
								<SectionHeader label="RECENT" color={colors.accent} padding="px-3 pt-3 pb-1" />
							)}
							<div
								id={`${listId}-${index}`}
								ref={(row) => {
									rowRefs.current[index] = row;
								}}
								role="option"
								aria-selected={selected}
								onClick={() => void pick(modal)}
								onMouseMove={() => setSelectedIndex(index)}
								className="flex items-center gap-3 px-3 py-2 rounded cursor-pointer"
								style={{ backgroundColor: selected ? colors.bgActivity : undefined }}
							>
								<div className="flex-1 min-w-0">
									<div
										className="text-sm truncate"
										style={{ color: colors.textMain }}
										title={modal.title}
									>
										{modal.title}
									</div>
									<div className="text-xs truncate" style={{ color: colors.textDim }}>
										{modal.agentName ?? 'A script'}
										{at !== undefined && ` · ${formatRelativeTime(at)}`}
									</div>
								</div>
								<MiniBadge
									label={label}
									theme={theme}
									color={color}
									className="whitespace-nowrap"
								/>
							</div>
						</Fragment>
					);
				})}
				{error ? (
					<p className="px-3 py-2 text-xs select-text" style={{ color: colors.error }}>
						Could not read the recent ones: {error}
					</p>
				) : (
					recent !== null &&
					rows.length === 0 && (
						<EmptyStatePlaceholder
							theme={theme}
							icon={<Bot className="w-8 h-8" />}
							title="No agent modals in the last day"
							description="Reports and forms your agents show you are listed here, so you can open one again."
							verticalPadding="py-8"
						/>
					)
				)}
			</div>
		</Modal>
	);
}
