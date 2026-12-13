import { memo, useState, useMemo, useRef, useEffect } from 'react';
import { Bot, Terminal } from 'lucide-react';
import type { Theme } from '../../../types';
import { PipelineDrawer } from './PipelineDrawer';

export interface AgentSessionInfo {
	id: string;
	groupId?: string;
	name: string;
	toolType: string;
}

export interface AgentDrawerProps {
	isOpen: boolean;
	onClose: () => void;
	sessions: AgentSessionInfo[];
	groups?: { id: string; name: string; emoji: string }[];
	onCanvasSessionIds?: Set<string>;
	theme: Theme;
}

function handleDragStart(e: React.DragEvent, session: AgentSessionInfo) {
	e.dataTransfer.setData(
		'application/cue-pipeline',
		JSON.stringify({
			type: 'agent',
			sessionId: session.id,
			sessionName: session.name,
			toolType: session.toolType,
		})
	);
	e.dataTransfer.effectAllowed = 'move';
}

function handleStandaloneCommandDragStart(e: React.DragEvent) {
	// Unbound command: user picks the owning session in the config panel after
	// dropping. The drop handler creates a CommandNode with owningSessionId=''.
	e.dataTransfer.setData('application/cue-pipeline', JSON.stringify({ type: 'command' }));
	e.dataTransfer.effectAllowed = 'move';
}

export const AgentDrawer = memo(function AgentDrawer({
	isOpen,
	onClose,
	sessions,
	groups,
	onCanvasSessionIds,
	theme,
}: AgentDrawerProps) {
	const [search, setSearch] = useState('');
	const searchInputRef = useRef<HTMLInputElement>(null);

	// Auto-focus search input when drawer opens
	useEffect(() => {
		if (isOpen) {
			const timer = setTimeout(() => searchInputRef.current?.focus(), 50);
			return () => clearTimeout(timer);
		}
	}, [isOpen]);

	const filtered = useMemo(() => {
		if (!search.trim()) return sessions;
		const q = search.toLowerCase();
		return sessions.filter(
			(s) => s.name.toLowerCase().includes(q) || s.toolType.toLowerCase().includes(q)
		);
	}, [sessions, search]);

	const groupMap = useMemo(() => {
		const map = new Map<string, { name: string; emoji: string }>();
		for (const g of groups ?? []) {
			map.set(g.id, { name: g.name, emoji: g.emoji });
		}
		return map;
	}, [groups]);

	// Group by user-defined groups, alphabetize groups (ungrouped last), alphabetize agents within each group
	const grouped = useMemo(() => {
		const result = new Map<
			string,
			{ label: string; sortName: string; sessions: AgentSessionInfo[] }
		>();
		for (const s of filtered) {
			const key = s.groupId ?? '__ungrouped__';
			if (!result.has(key)) {
				const g = s.groupId ? groupMap.get(s.groupId) : undefined;
				const label = g ? `${g.emoji} ${g.name}` : 'Ungrouped';
				const sortName = g ? g.name : 'Ungrouped';
				result.set(key, { label, sortName, sessions: [] });
			}
			result.get(key)!.sessions.push(s);
		}
		for (const entry of result.values()) {
			entry.sessions.sort((a, b) => a.name.localeCompare(b.name));
		}
		return new Map(
			Array.from(result.entries()).sort(([keyA, a], [keyB, b]) => {
				if (keyA === '__ungrouped__') return 1;
				if (keyB === '__ungrouped__') return -1;
				return a.sortName.localeCompare(b.sortName);
			})
		);
	}, [filtered, groupMap]);

	return (
		<PipelineDrawer
			side="right"
			width={240}
			isOpen={isOpen}
			title="Agents"
			onClose={onClose}
			theme={theme}
			search={search}
			onSearchChange={setSearch}
			searchPlaceholder="Search agents..."
			searchInputRef={searchInputRef}
		>
			{/* Nodes section - drag the Command pill to add an unbound command
			 *  node (shell or agent message). Hidden when searching to avoid clutter. */}
			{!search.trim() && (
				<div style={{ marginBottom: 4 }}>
					<div
						style={{
							color: theme.colors.textDim,
							fontSize: 10,
							fontWeight: 600,
							textTransform: 'uppercase',
							letterSpacing: '0.05em',
							padding: '8px 4px 4px',
						}}
					>
						Nodes
					</div>
					<div
						data-testid="command-pill"
						draggable
						onDragStart={handleStandaloneCommandDragStart}
						style={{
							display: 'flex',
							alignItems: 'center',
							gap: 8,
							padding: '8px 10px',
							marginBottom: 4,
							borderRadius: 6,
							backgroundColor: theme.colors.bgActivity,
							borderLeft: `3px solid ${theme.colors.warning}`,
							cursor: 'grab',
							transition: 'filter 0.15s',
						}}
						onMouseEnter={(e) => {
							(e.currentTarget as HTMLElement).style.filter = 'brightness(1.2)';
						}}
						onMouseLeave={(e) => {
							(e.currentTarget as HTMLElement).style.filter = 'brightness(1)';
						}}
					>
						<Terminal size={14} style={{ color: theme.colors.warning, flexShrink: 0 }} />
						<div style={{ flex: 1, minWidth: 0 }}>
							<div style={{ color: theme.colors.textMain, fontSize: 12, fontWeight: 500 }}>
								Command
							</div>
							<div style={{ color: theme.colors.textDim, fontSize: 10 }}>
								shell or agent message
							</div>
						</div>
					</div>
				</div>
			)}

			{Array.from(grouped.entries()).map(([key, { label, sessions: agents }]) => (
				<div key={key}>
					{grouped.size > 1 && (
						<div
							style={{
								color: theme.colors.textDim,
								fontSize: 10,
								fontWeight: 600,
								textTransform: 'uppercase',
								letterSpacing: '0.05em',
								padding: '8px 4px 4px',
							}}
						>
							{label}
						</div>
					)}
					{agents.map((session) => {
						const isOnCanvas = onCanvasSessionIds?.has(session.id) ?? false;
						return (
							<div
								key={session.id}
								draggable
								onDragStart={(e) => handleDragStart(e, session)}
								style={{
									display: 'flex',
									alignItems: 'center',
									gap: 8,
									padding: '8px 10px',
									marginBottom: 4,
									borderRadius: 6,
									backgroundColor: theme.colors.bgActivity,
									cursor: 'grab',
									transition: 'filter 0.15s',
								}}
								onMouseEnter={(e) => {
									(e.currentTarget as HTMLElement).style.filter = 'brightness(1.2)';
								}}
								onMouseLeave={(e) => {
									(e.currentTarget as HTMLElement).style.filter = 'brightness(1)';
								}}
							>
								<Bot size={14} style={{ color: theme.colors.textDim, flexShrink: 0 }} />
								<div style={{ flex: 1, minWidth: 0 }}>
									<div
										style={{
											color: theme.colors.textMain,
											fontSize: 12,
											fontWeight: 500,
											whiteSpace: 'nowrap',
											overflow: 'hidden',
											textOverflow: 'ellipsis',
										}}
									>
										{session.name}
									</div>
									<div style={{ color: theme.colors.textDim, fontSize: 10 }}>
										{session.toolType}
									</div>
								</div>
								{isOnCanvas && (
									<div
										style={{
											display: 'flex',
											flexDirection: 'column',
											alignItems: 'flex-end',
											gap: 2,
											flexShrink: 0,
										}}
									>
										<div
											style={{
												width: 6,
												height: 6,
												borderRadius: '50%',
												backgroundColor: theme.colors.success,
											}}
										/>
										<span
											style={{
												fontSize: 9,
												color: theme.colors.textDim,
												whiteSpace: 'nowrap',
											}}
										>
											on canvas
										</span>
									</div>
								)}
							</div>
						);
					})}
				</div>
			))}
			{filtered.length === 0 && (
				<div
					style={{
						color: theme.colors.textDim,
						fontSize: 12,
						textAlign: 'center',
						padding: '20px 0',
					}}
				>
					{search ? 'No agents match' : 'No agents available'}
				</div>
			)}
		</PipelineDrawer>
	);
});
