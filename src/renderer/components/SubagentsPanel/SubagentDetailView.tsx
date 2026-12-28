import { useState, type ReactNode } from 'react';
import type { AITab, LogEntry, Session, Theme } from '../../types';
import { agentSubagentLineage } from '../../../shared/maestro-lib/providers/capabilities';
import { subagentContent } from '../../../shared/subagents/subagentTree';
import type { SubagentNode, SubagentStep } from '../../../shared/subagents/types';
import { useSubagentDetail } from '../../hooks/subagents/useSubagentDetail';
import { useStickToBottom } from '../../hooks/ui/useStickToBottom';
import { isHostedAgent } from '../../services/subagents';
import type { SubagentRead } from '../../stores/subagentStore';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';
import { Markdown } from '../Markdown';
import { ToolBadge } from '../TerminalOutput/components/ToolBadge';
import { TranscriptLoadNotice } from '../TerminalOutput/components/TranscriptLoadNotice';
import { CopyIconButton } from '../ui/CopyIconButton';
import { Spinner } from '../ui/Spinner';

/** Steps drawn before the user asks for the earlier ones. */
const RECENT_STEPS = 100;

/** The transcript row the chat draws for this tool call, so a step looks the same here. */
function stepLogEntry(step: Extract<SubagentStep, { kind: 'tool' }>): LogEntry {
	return {
		id: step.id,
		source: 'tool',
		text: step.name,
		timestamp: step.timestamp ?? 0,
		metadata: { toolState: { status: step.status, input: step.input, output: step.output } },
	};
}

/** Why the steps and texts are only what the tab kept, or null when they are whole. */
function limitedReason(
	session: Session,
	node: SubagentNode,
	read: SubagentRead | undefined
): string | null {
	const kept = 'This is what the tab holds: long text is cut.';
	if (agentSubagentLineage(session.toolType) !== 'transcript') {
		return `The provider keeps no transcript for a subagent. ${kept}`;
	}
	if (isHostedAgent(session)) {
		return `The subagent transcripts are on the host this agent runs on. ${kept}`;
	}
	if (read && !read.error && !read.records.some((record) => record.toolCallId === node.id)) {
		return `This subagent has no transcript on disk. ${kept}`;
	}
	return null;
}

function Section({
	theme,
	title,
	copy,
	children,
}: {
	theme: Theme;
	title: string;
	copy?: string;
	children: ReactNode;
}) {
	return (
		<section aria-label={title}>
			<div className="flex items-center gap-1 pb-1">
				<h4 className="text-xs font-bold" style={{ color: theme.colors.textDim }}>
					{title}
				</h4>
				{copy && (
					<CopyIconButton
						value={copy}
						theme={theme}
						title={`Copy ${title.toLowerCase()}`}
						iconClassName="w-3 h-3"
						flash
					/>
				)}
			</div>
			{children}
		</section>
	);
}

interface SubagentDetailViewProps {
	theme: Theme;
	session: Session;
	tab: AITab;
	node: SubagentNode;
	read: SubagentRead | undefined;
	onFileClick?: (path: string) => void;
}

/** What one subagent was asked, what it did, and what it answered. */
export function SubagentDetailView({
	theme,
	session,
	tab,
	node,
	read,
	onFileClick,
}: SubagentDetailViewProps) {
	const record = read?.records.find((candidate) => candidate.toolCallId === node.id);
	const { detail, loading, error, retry } = useSubagentDetail(session, tab, record);
	const { prompt, steps, answer } = subagentContent(node, detail);
	const [showAll, setShowAll] = useState(false);
	const running = node.status === 'running';
	const stepsRef = useStickToBottom<HTMLDivElement>(steps, running);

	const hidden = showAll ? 0 : Math.max(0, steps.length - RECENT_STEPS);
	const limited = limitedReason(session, node, read);
	const box = 'max-h-72 overflow-y-auto scrollbar-thin rounded border px-2 py-1.5 select-text';
	const boxStyle = {
		borderColor: theme.colors.border,
		backgroundColor: theme.colors.bgMain,
		color: theme.colors.textMain,
	};
	const sshRemoteId = getSessionSshRemoteId(session);
	// Links and images resolve as they do in the chat: from the agent's folder, on its machine.
	const markdown = (content: string) => (
		<Markdown
			content={content}
			theme={theme}
			preset="chat"
			className="text-xs"
			fileTree={session.fileTree}
			cwd={
				session.cwd?.startsWith(session.fullPath)
					? session.cwd.slice(session.fullPath.length + 1)
					: ''
			}
			projectRoot={session.fullPath}
			onFileClick={onFileClick}
			sshRemoteId={sshRemoteId}
		/>
	);

	return (
		<div className="flex flex-col gap-3 pb-3 pt-1">
			{error && (
				<TranscriptLoadNotice
					theme={theme}
					title="This subagent's transcript could not be read"
					reason={error}
					onRetry={retry}
				/>
			)}
			{limited && (
				<p className="text-xs" style={{ color: theme.colors.textDim }}>
					{limited}
				</p>
			)}

			{prompt && (
				<Section theme={theme} title="Prompt" copy={prompt}>
					<div className={box} style={boxStyle}>
						{markdown(prompt)}
					</div>
				</Section>
			)}

			<Section theme={theme} title={steps.length > 0 ? `Steps (${steps.length})` : 'Steps'}>
				{steps.length === 0 ? (
					<p className="flex items-center gap-2 text-xs" style={{ color: theme.colors.textDim }}>
						{loading && <Spinner size={12} decorative />}
						{loading
							? 'Reading the transcript'
							: running
								? 'No steps yet'
								: 'It took no steps before it answered'}
					</p>
				) : (
					<div ref={stepsRef} className={`${box} flex flex-col gap-2 text-xs`} style={boxStyle}>
						{hidden > 0 && (
							<button
								type="button"
								className="self-start whitespace-nowrap hover:underline"
								style={{ color: theme.colors.accent }}
								onClick={() => setShowAll(true)}
							>
								Show {hidden} earlier steps
							</button>
						)}
						{steps.slice(hidden).map((step) =>
							step.kind === 'tool' ? (
								<div key={step.id} className="min-w-0">
									<ToolBadge
										log={stepLogEntry(step)}
										theme={theme}
										onFileClick={onFileClick}
										sshRemoteId={sshRemoteId}
									/>
								</div>
							) : (
								<div key={step.id} className="min-w-0">
									{step.received && (
										<div className="font-bold" style={{ color: theme.colors.textDim }}>
											Message sent to it
										</div>
									)}
									{markdown(step.text)}
								</div>
							)
						)}
					</div>
				)}
			</Section>

			{answer && (
				<Section theme={theme} title="Answer" copy={answer}>
					<div className={box} style={boxStyle}>
						{markdown(answer)}
					</div>
				</Section>
			)}
		</div>
	);
}
