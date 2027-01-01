import { memo, useCallback } from 'react';
import { ChevronDown, ClipboardCheck, Compass, Folder, Sparkles, Wrench } from 'lucide-react';
import type { Theme } from '../../../types';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { getBasename } from '../../../../shared/formatters';
import { pickDirectory } from '../../../services/pathPicker';
import { changeConversationFolder } from '../../../services/studioProviderSwitch';
import { selectAiComposerValue, useComposerInputStore } from '../../../stores/composerInputStore';
import { useSessionStore } from '../../../stores/sessionStore';
import { usePhoneLayout } from '../../../hooks/ui/useViewportBreakpoint';
import { ConductorArc, StudioGlyph } from '../../SessionList/StudioStatus';
import { StudioStart } from './StudioStart';
import { StudioWorktreeChoice } from './StudioWorktreeChoice';

interface StudioEmptyStateProps {
	theme: Theme;
	sessionId?: string;
	tabId?: string;
	sshRemoteId?: string | null;
	isConversation?: boolean;
	/** True only when the thread is an unstarted conversation whose cwd can still be changed. */
	canChangeFolder?: boolean;
	agentName: string;
	toolType: string;
	cwd: string;
	onReview?: () => void;
}

const STARTER_CARDS = [
	{
		id: 'tour',
		title: 'Show me around',
		hint: 'Explain this project in plain English',
		Icon: Compass,
		prompt:
			'Give me a plain-English tour of this project: what it does, its main parts, and where to start. Do not change any files yet.',
	},
	{
		id: 'build',
		title: 'Build something new',
		hint: 'Turn a rough idea into a step-by-step plan',
		Icon: Sparkles,
		prompt:
			'I want to build something new here. Ask me a couple of quick questions first, then propose a simple plan. My idea: ',
	},
	{
		id: 'fix',
		title: 'Fix a problem',
		hint: 'Find what went wrong and repair it safely',
		Icon: Wrench,
		prompt:
			'Something is not working as expected. Help me track down the root cause and fix it safely. Here is what happened: ',
	},
	{
		id: 'review',
		title: 'Check my work',
		hint: 'Review recent edits before shipping',
		Icon: ClipboardCheck,
		prompt:
			'Look over the recent changes in this folder. Summarize what changed, flag any bugs or edge cases, and tell me what to fix first.',
	},
] as const;

/**
 * Step 1 of a fresh Studio thread: warm Conductor's Arc hero, plain-English
 * starter cards for newcomers and veterans alike, and a workspace staging bar.
 *
 * `data-studio-empty` is also the hook studio.css uses to lift the composer up
 * under this greeting until the first message lands. Rendered only while the
 * `studio` Encore Feature is on.
 */
export const StudioEmptyState = memo(function StudioEmptyState({
	theme,
	sessionId,
	tabId,
	sshRemoteId,
	isConversation = false,
	canChangeFolder = false,
	agentName,
	toolType,
	cwd,
	onReview,
}: StudioEmptyStateProps) {
	// A thread in its own worktree still belongs to the project it was made from.
	const worktreeOf = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId)?.worktreeOf);
	const hasDraft = useComposerInputStore((s) => selectAiComposerValue(s).trim().length > 0);
	const folder = getBasename(worktreeOf ?? cwd);
	const phone = usePhoneLayout();

	const handleChangeFolder = useCallback(async () => {
		if (!sessionId) return;
		const picked = await pickDirectory({
			title: 'Change Thread Project Folder',
			startPath: cwd,
			sshRemoteId: sshRemoteId ?? undefined,
		});
		if (picked) {
			await changeConversationFolder(sessionId, picked);
		}
	}, [sessionId, cwd, sshRemoteId]);

	const handlePickStarter = useCallback(
		(prompt: string) => {
			if (sessionId && tabId) {
				const sessionState = useSessionStore.getState();
				const owner = sessionState.sessions.find((s) => s.id === sessionId);
				if (owner && owner.activeTabId !== tabId) {
					sessionState.setSessions((prev) =>
						prev.map((s) => (s.id === sessionId ? { ...s, activeTabId: tabId } : s))
					);
				}
			}
			useComposerInputStore.getState().loadAiDraft(tabId ?? null, prompt, 'off');
			const focusComposer = () => {
				const box = document.querySelector<HTMLTextAreaElement>(
					'[data-tour="input-area"] textarea'
				);
				if (!box) return false;
				box.focus();
				box.setSelectionRange(prompt.length, prompt.length);
				return true;
			};
			requestAnimationFrame(() => {
				if (focusComposer()) return;
				const handle = document.querySelector<HTMLButtonElement>(
					'[data-testid="phone-composer-handle"][aria-expanded="false"]'
				);
				if (handle) {
					handle.click();
					requestAnimationFrame(() => {
						requestAnimationFrame(() => {
							focusComposer();
						});
					});
				}
			});
		},
		[sessionId, tabId]
	);

	return (
		<div data-studio-empty className="flex flex-col items-start min-w-0">
			<div data-studio-empty-hero>
				<ConductorArc variant="hero" />
				<h2 style={{ color: theme.colors.textMain }}>
					{isConversation ? 'What would you like to make?' : `Ready to work in ${agentName}`}
				</h2>
				<p data-studio-empty-lead>
					Describe it in your own words, or pick a starting point. You can watch every step as it
					happens.
				</p>
			</div>

			{isConversation && canChangeFolder && sessionId ? (
				<div
					data-studio-empty-subtitle
					className="flex flex-wrap items-center max-w-full"
					style={{ color: theme.colors.textDim }}
				>
					<button
						type="button"
						data-studio-empty-folder-picker
						onClick={() => void handleChangeFolder()}
						title={`Change folder (${cwd})`}
					>
						<Folder size={14} className="shrink-0" aria-hidden="true" />
						<span className="truncate">{folder || cwd}</span>
						<ChevronDown size={14} className="shrink-0" aria-hidden="true" />
					</button>
					<StudioWorktreeChoice key={sessionId} theme={theme} sessionId={sessionId} />
				</div>
			) : (
				<p
					data-studio-empty-subtitle
					className="max-w-full truncate"
					style={{ color: theme.colors.textDim }}
				>
					{folder ? `${getAgentDisplayName(toolType)} in ${folder}` : getAgentDisplayName(toolType)}
				</p>
			)}

			{!hasDraft && (
				<div data-studio-starters role="group" aria-label="Starting ideas">
					{STARTER_CARDS.map(({ id, title, hint, Icon, prompt }) => (
						<button
							key={id}
							type="button"
							className="card-button"
							data-studio-starter={id}
							onClick={() => handlePickStarter(prompt)}
						>
							<span data-studio-starter-icon aria-hidden="true">
								<Icon size={17} />
							</span>
							<span data-studio-starter-copy>
								<strong>{title}</strong>
								<span>{hint}</span>
							</span>
						</button>
					))}
				</div>
			)}

			{!hasDraft && !phone && (
				<div data-studio-status-legend aria-hidden="true">
					<span data-studio-legend-prefix>Status key</span>
					<span data-tone="working">
						<StudioGlyph tone="working" />
						Working
					</span>
					<span data-tone="waiting">
						<StudioGlyph tone="waiting" />
						Needs you
					</span>
					<span data-tone="done">
						<StudioGlyph tone="done" />
						Done
					</span>
				</div>
			)}

			{phone && sessionId && <StudioStart sessionId={sessionId} onReview={onReview} />}
		</div>
	);
});
