import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { Theme } from '../types';
import {
	getAgentDisplayName,
	getPermissionModeLabel,
	hasStandardApprovalChannel,
} from '../../shared/agentMetadata';
import { pickDirectory } from '../services/pathPicker';
import { createQuickConversation } from '../services/studioProviderSwitch';
import { useAgentStore } from '../stores/agentStore';
import { useStudioThreadsStore } from '../stores/studioThreadsStore';
import { resolveDefaultConversationProvider } from '../utils/studioThreads';
import type { PermissionMode } from './InputArea/components/ComposerOptionsSheet';
import { ACCESS_EXPLANATIONS } from './InputArea/components/accessExplanations';
import { Spinner } from './ui/Spinner';

/** Nothing exists yet: one step to a working thread, and the way to a full agent. */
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
	const modes: PermissionMode[] = canAsk ? ['full', 'standard', 'readonly'] : ['full', 'readonly'];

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

	return (
		<div data-studio-first-run>
			<h1 style={{ color: theme.colors.textMain }}>What should we work on?</h1>
			<p style={{ color: theme.colors.textDim }}>
				Open a project folder to start a thread: one conversation about that project.{' '}
				{agentsDetected && !provider
					? 'No coding CLI was found on this computer. Install one, such as Claude Code or Codex, first.'
					: `Maestro runs ${agentsDetected && provider ? getAgentDisplayName(provider) : 'the coding CLI you already use'}, with its own login, settings and tools.`}
			</p>
			<fieldset>
				<legend style={{ color: theme.colors.textMain }}>First, what may it do?</legend>
				{modes.map((mode) => (
					<label key={mode} style={{ color: theme.colors.textMain }}>
						<input
							type="radio"
							name="studio-first-access"
							checked={access === mode}
							onChange={() => setAccess(mode)}
							style={{ accentColor: theme.colors.accent }}
						/>
						<span className="flex-1">
							<span className="block">{getPermissionModeLabel(mode, provider ?? undefined)}</span>
							<span className="block" style={{ color: theme.colors.textDim }}>
								{ACCESS_EXPLANATIONS[mode]}
							</span>
						</span>
					</label>
				))}
			</fieldset>
			<div>
				<button
					type="button"
					data-primary
					disabled={starting || !access}
					onClick={() => void openFolder()}
					style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
				>
					{starting ? <Spinner size={16} /> : <FolderOpen size={17} aria-hidden="true" />}
					Open a folder
				</button>
				<button type="button" onClick={onNewAgent} style={{ color: theme.colors.textMain }}>
					Set up an agent instead
				</button>
			</div>
			<p style={{ color: theme.colors.textDim }}>
				An agent is a lasting setup you come back to, with its own name, settings and tabs. You can
				change what a thread may do under its message box at any time.
			</p>
		</div>
	);
}
