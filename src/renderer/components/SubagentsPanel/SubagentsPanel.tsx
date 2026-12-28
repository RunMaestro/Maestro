/**
 * The Subagents tab of the Right Bar: every subagent the active AI tab started,
 * nested under the one that started it. A row opens to the prompt it got, the steps
 * it took and the answer it returned.
 */

import {
	forwardRef,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
	type ReactNode,
} from 'react';
import { ChevronRight } from 'lucide-react';
import type { AITab, Session, Theme } from '../../types';
import { formatDurationHuman } from '../../../shared/duration';
import { generateTerminalProseStyles } from '../../utils/markdownConfig';
import { formatModelDisplayName } from '../../utils/modelFamily';
import type { SubagentNode, SubagentTree } from '../../../shared/subagents/types';
import { useActiveTabSubagents } from '../../hooks/subagents/useSubagents';
import { refreshSubagentRecords } from '../../services/subagents';
import type { SubagentRead } from '../../stores/subagentStore';
import { TranscriptLoadNotice } from '../TerminalOutput/components/TranscriptLoadNotice';
import { ElapsedTimeDisplay } from '../ui/ElapsedTimeDisplay';
import { SubagentDetailView } from './SubagentDetailView';
import { SubagentStatusIcon } from './SubagentStatusIcon';

const PROSE_SCOPE = 'subagents-panel';

export interface SubagentsPanelHandle {
	focus: () => void;
}

interface SubagentsPanelProps {
	theme: Theme;
	onFileClick?: (path: string) => void;
}

const ROW_SELECTOR = '[data-subagent-row]';
/** Indent per level, and the level it stops growing at in a narrow Right Bar. */
const INDENT_PX = 14;
const MAX_INDENT_LEVEL = 4;

/** Up, Down, Home and End walk the rows; Enter and Space open one, as on any button. */
function handleRowKeys(e: KeyboardEvent<HTMLElement>): void {
	if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
	if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
	const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(ROW_SELECTOR));
	const current = rows.indexOf(e.target as HTMLElement);
	if (current < 0) return;
	const next = {
		ArrowUp: Math.max(0, current - 1),
		ArrowDown: Math.min(rows.length - 1, current + 1),
		Home: 0,
		End: rows.length - 1,
	}[e.key as 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'];
	e.preventDefault();
	e.stopPropagation();
	rows[next].focus();
}

function countLine({ nodes, runningCount }: SubagentTree): string {
	const total = `${nodes.length} subagent${nodes.length === 1 ? '' : 's'}`;
	return runningCount > 0 ? `${total}, ${runningCount} running` : total;
}

function SubagentRow({
	theme,
	node,
	open,
	onToggle,
	children,
}: {
	theme: Theme;
	node: SubagentNode;
	open: boolean;
	onToggle: () => void;
	children: ReactNode;
}) {
	const facts = [
		node.agentType !== node.name ? node.agentType : undefined,
		node.model ? formatModelDisplayName(node.model) : undefined,
		node.background ? 'background' : undefined,
	].filter(Boolean);
	return (
		<li
			style={{ paddingLeft: Math.min(node.depth, MAX_INDENT_LEVEL) * INDENT_PX }}
			data-subagent-status={node.status}
		>
			<button
				type="button"
				data-subagent-row
				aria-expanded={open}
				onClick={onToggle}
				className="flex w-full min-w-0 items-center gap-2 rounded px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover-wash)]"
			>
				<SubagentStatusIcon theme={theme} status={node.status} />
				<span className="min-w-0 flex-1">
					<span
						className="block truncate text-sm"
						style={{ color: theme.colors.textMain }}
						title={node.name}
					>
						{node.name}
					</span>
					{facts.length > 0 && (
						<span className="block truncate text-xs" style={{ color: theme.colors.textDim }}>
							{facts.join(', ')}
						</span>
					)}
				</span>
				{node.startedAt !== undefined &&
					(node.status === 'running' ? (
						<ElapsedTimeDisplay
							startTime={node.startedAt}
							textColor={theme.colors.textDim}
							className="shrink-0 whitespace-nowrap text-xs tabular-nums"
						/>
					) : (
						node.endedAt !== undefined && (
							<span
								className="shrink-0 whitespace-nowrap text-xs tabular-nums"
								style={{ color: theme.colors.textDim }}
							>
								{formatDurationHuman(node.endedAt - node.startedAt)}
							</span>
						)
					))}
				<ChevronRight
					className="h-3.5 w-3.5 shrink-0 transition-transform"
					style={{ color: theme.colors.textDim, transform: open ? 'rotate(90deg)' : undefined }}
					aria-hidden="true"
				/>
			</button>
			{open && <div className="pl-6 pr-1">{children}</div>}
		</li>
	);
}

function SubagentList({
	theme,
	session,
	tab,
	tree,
	read,
	onFileClick,
}: SubagentsPanelProps & {
	session: Session;
	tab: AITab;
	tree: SubagentTree;
	read: SubagentRead | undefined;
}) {
	const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
	const toggle = (id: string) =>
		setOpenIds((previous) => {
			const next = new Set(previous);
			if (!next.delete(id)) next.add(id);
			return next;
		});

	return (
		<div className="py-3">
			<p className="px-1.5 pb-2 text-xs" style={{ color: theme.colors.textDim }} role="status">
				{countLine(tree)}
			</p>
			{read?.error && (
				<TranscriptLoadNotice
					theme={theme}
					title="The subagent transcripts could not be read"
					reason={read.error}
					onRetry={() => void refreshSubagentRecords(session.id, tab.id)}
				/>
			)}
			<ul onKeyDown={handleRowKeys} aria-label="Subagents of this tab">
				{tree.nodes.map((node) => (
					<SubagentRow
						key={node.id}
						theme={theme}
						node={node}
						open={openIds.has(node.id)}
						onToggle={() => toggle(node.id)}
					>
						<SubagentDetailView
							theme={theme}
							session={session}
							tab={tab}
							node={node}
							read={read}
							onFileClick={onFileClick}
						/>
					</SubagentRow>
				))}
			</ul>
		</div>
	);
}

export const SubagentsPanel = forwardRef<SubagentsPanelHandle, SubagentsPanelProps>(
	function SubagentsPanel({ theme, onFileClick }, ref) {
		const rootRef = useRef<HTMLDivElement>(null);
		useImperativeHandle(ref, () => ({
			focus: () => rootRef.current?.querySelector<HTMLElement>(ROW_SELECTOR)?.focus(),
		}));
		const proseStyles = useMemo(
			() => generateTerminalProseStyles(theme, `.${PROSE_SCOPE}`),
			[theme]
		);
		const active = useActiveTabSubagents();
		if (!active) return null;
		return (
			<div ref={rootRef} className={PROSE_SCOPE}>
				<style>{proseStyles}</style>
				<SubagentList
					key={`${active.tab.id}:${active.tab.agentSessionId}`}
					theme={theme}
					onFileClick={onFileClick}
					{...active}
				/>
			</div>
		);
	}
);
