import { useState } from 'react';
import type { Theme } from '../../types';
import type { PermissionDecision, PermissionRequestUI } from '../../stores/permissionRequestStore';
import { getBasename } from '../../../shared/formatters';
import { isImeComposing } from '../../utils/ime';
import { ToolDetailSurface } from '../TerminalOutput/components/ToolDetailViews';
import { describeToolRow } from '../TerminalOutput/utils/toolPresentation';

interface StudioPermissionBodyProps {
	theme: Theme;
	request: PermissionRequestUI;
	/** The provider asking, by name. */
	agentName: string;
	threadName?: string;
	folder?: string;
	/** The command or path, when there is no richer view of the action. */
	action: string;
	onDecide: (decision: PermissionDecision) => void;
}

/**
 * One request, decided with what a person needs in view: which thread asks, the
 * command or the edit itself, and how far each answer reaches. Deny holds the
 * focus, so a stray Enter never approves.
 */
export function StudioPermissionBody({
	theme,
	request,
	agentName,
	threadName,
	folder,
	action,
	onDecide,
}: StudioPermissionBodyProps) {
	const [instead, setInstead] = useState('');
	const { archetype } = describeToolRow(request.toolName, request.input, undefined, undefined);
	const isCommand = archetype === 'bash';
	const isChange = archetype === 'edit' || archetype === 'write';
	const purpose = request.input.description;

	const deny = () =>
		onDecide({
			behavior: 'deny',
			message: instead.trim()
				? `Denied by the user, who said to do this instead: ${instead.trim()}`
				: 'Denied by user.',
		});

	return (
		<div data-studio-permission>
			<h2 style={{ color: theme.colors.textMain }}>
				{isCommand
					? `Let ${agentName} run this command?`
					: isChange
						? `Let ${agentName} change this file?`
						: `Let ${agentName} use ${request.toolName}?`}
			</h2>
			{threadName && (
				<p style={{ color: theme.colors.textDim }}>
					{folder ? `${threadName}, in ${getBasename(folder)}` : threadName}
				</p>
			)}
			{isChange ? (
				<div data-studio-permission-change>
					<ToolDetailSurface
						archetype={archetype}
						toolName={request.toolName}
						input={request.input}
						output={undefined}
						status="completed"
						theme={theme}
					/>
				</div>
			) : (
				<pre className="select-text scrollbar-thin" style={{ color: theme.colors.textMain }}>
					{action}
				</pre>
			)}
			{isCommand && typeof purpose === 'string' && purpose && (
				<p style={{ color: theme.colors.textDim }}>{purpose}</p>
			)}
			<input
				type="text"
				value={instead}
				onChange={(e) => setInstead(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === 'Enter' && !isImeComposing(e) && instead.trim()) deny();
				}}
				placeholder={`Tell ${agentName} what to do instead`}
				aria-label={`Tell ${agentName} what to do instead`}
				style={{ color: theme.colors.textMain }}
			/>
			<div data-studio-permission-actions>
				<button type="button" autoFocus onClick={deny} style={{ color: theme.colors.textMain }}>
					{instead.trim() ? 'Deny and send' : 'Deny'}
				</button>
				{request.turnScoped && (
					<button
						type="button"
						onClick={() => onDecide({ behavior: 'allow', forTurn: true })}
						style={{ color: theme.colors.textMain }}
					>
						Allow for this turn
					</button>
				)}
				<button
					type="button"
					data-primary
					onClick={() => onDecide({ behavior: 'allow' })}
					style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
				>
					Allow once
				</button>
			</div>
			{request.turnScoped && (
				<p style={{ color: theme.colors.textDim }}>
					For this turn covers every {request.toolName} request until {agentName} finishes this
					reply. The next turn asks again.
				</p>
			)}
		</div>
	);
}
