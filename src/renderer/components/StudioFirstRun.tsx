import { useEffect, useState } from 'react';
import { Eye, FolderOpen, Hand, Zap } from 'lucide-react';
import type { Theme } from '../types';
import { getAgentDisplayName, hasStandardApprovalChannel } from '../../shared/agentMetadata';
import { pickDirectory } from '../services/pathPicker';
import { createQuickConversation } from '../services/studioProviderSwitch';
import { useAgentStore } from '../stores/agentStore';
import { useStudioThreadsStore } from '../stores/studioThreadsStore';
import { resolveDefaultConversationProvider } from '../utils/studioThreads';
import type { PermissionMode } from './InputArea/components/ComposerOptionsSheet';
import { ConductorArc } from './SessionList/StudioStatus';
import { Spinner } from './ui/Spinner';

const FIRST_RUN_CARD_COPY: Record<
	PermissionMode,
	{ title: string; summary: string; badge?: string; Icon: typeof Hand }
> = {
	standard: {
		title: 'Ask me first',
		summary: 'Checks with you before changing files or running commands.',
		badge: 'Recommended',
		Icon: Hand,
	},
	readonly: {
		title: 'Just look around',
		summary: 'Reads your files and explains things without changing anything.',
		Icon: Eye,
	},
	full: {
		title: 'Work independently',
		summary: 'Edits files and runs commands automatically to finish tasks faster.',
		Icon: Zap,
	},
};

/** Step 1 with zero threads: warm Conductor's Stage welcome and tactile permission cards. */
export function StudioFirstRun({ theme, onNewAgent }: { theme: Theme; onNewAgent: () => void }) {
	const [starting, setStarting] = useState(false);
	// Nothing is chosen for the person: what it may do is the one thing to decide here.
	const [access, setAccess] = useState<PermissionMode | null>(null);
	const availableAgents = useAgentStore((s) => s.availableAgents);
	const agentsDetected = useAgentStore((s) => s.agentsDetected);
	const defaultCli = useStudioThreadsStore((s) => s.defaultCli);
	const provider = resolveDefaultConversationProvider(defaultCli, availableAgents, agentsDetected);
	const canAsk =
		provider !== null &&
		availableAgents.find((agent) => agent.id === provider)?.capabilities
			?.supportsStandardPermissionMode === true &&
		hasStandardApprovalChannel({ toolType: provider });
	const modes: PermissionMode[] = canAsk ? ['standard', 'readonly', 'full'] : ['readonly', 'full'];

	// What it may do depends on the CLI, so the installed ones are looked up here.
	useEffect(() => {
		const { agentsDetected, refreshAgents } = useAgentStore.getState();
		if (!agentsDetected) void refreshAgents();
	}, []);

	const openFolder = async () => {
		if (!access) return;
		const folder = await pickDirectory({ title: 'Open Project Folder' });
		if (!folder) return;
		setStarting(true);
		try {
			await createQuickConversation({ workingDir: folder, permissionMode: access });
		} finally {
			setStarting(false);
		}
	};

	const noCliFound = agentsDetected && !provider;

	return (
		<div data-studio-first-run>
			<ConductorArc variant="hero" />
			<h1 style={{ color: theme.colors.textMain }}>Welcome to Maestro</h1>
			<p data-studio-first-run-lead style={{ color: theme.colors.textDim }}>
				You lead, your AI helpers do the work.{' '}
				{noCliFound
					? 'Install a coding assistant first (such as Claude Code, Codex, or Oh My Pi), then come back here.'
					: `Maestro conducts ${agentsDetected && provider ? getAgentDisplayName(provider) : 'your coding assistant'} across your folders with live status for every task.`}
			</p>
			<fieldset>
				<legend style={{ color: theme.colors.textMain }}>
					How much freedom should your assistant have?
				</legend>
				<div data-studio-first-run-cards>
					{modes.map((mode) => {
						const { title, summary, badge, Icon } = FIRST_RUN_CARD_COPY[mode];
						return (
							<label
								key={mode}
								data-studio-access-card
								data-selected={access === mode || undefined}
								style={{ color: theme.colors.textMain }}
							>
								<input
									type="radio"
									name="studio-first-access"
									checked={access === mode}
									onChange={() => setAccess(mode)}
									style={{ accentColor: theme.colors.accent }}
								/>
								<span data-studio-access-card-top>
									<span data-studio-access-card-icon aria-hidden="true">
										<Icon size={17} />
									</span>
									{badge && <span data-studio-access-card-badge>{badge}</span>}
								</span>
								<strong className="block">{title}</strong>
								<span data-studio-access-card-summary style={{ color: theme.colors.textDim }}>
									{summary}
								</span>
							</label>
						);
					})}
				</div>
			</fieldset>
			<div data-studio-first-run-actions>
				<button
					type="button"
					data-primary
					disabled={starting || !access || noCliFound}
					onClick={() => void openFolder()}
					style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
				>
					{starting ? <Spinner size={16} /> : <FolderOpen size={17} aria-hidden="true" />}
					Choose a project folder
				</button>
				<button
					type="button"
					data-secondary-link
					onClick={onNewAgent}
					style={{ color: theme.colors.textDim }}
				>
					Or configure a custom agent
				</button>
			</div>
			<p data-studio-first-run-footnote style={{ color: theme.colors.textDim }}>
				You can change permissions any time below the message box.
			</p>
		</div>
	);
}
