import type { AgentError, Theme } from '../types';
import { agentErrorCause, agentErrorOutput } from '../utils/agentErrorReport';
import { CopyIconButton } from './ui/CopyIconButton';

interface StudioFailureDetailsProps {
	theme: Theme;
	error: AgentError;
	/** The last command the failed turn ran. */
	lastCommand?: string;
	/** The whole error as text, for the copy button. */
	report: () => string;
}

/** Why a turn failed and what it printed last: the evidence behind the bar above a thread. */
export function StudioFailureDetails({
	theme,
	error,
	lastCommand,
	report,
}: StudioFailureDetailsProps) {
	// The dialog's title already says that it stopped.
	const cause = agentErrorCause(error).replace(/^.+? stopped: /, '');
	const printed = agentErrorOutput(error);
	// Output that is only the cause again adds nothing under it.
	const output = printed === cause ? '' : printed;
	const { command, exitCode } = error.raw ?? {};
	const facts: Array<[label: string, value: string, code?: boolean]> = [
		['Time', new Date(error.timestamp).toLocaleString()],
	];
	if (exitCode !== undefined) facts.unshift(['Exit code', String(exitCode)]);
	if (command) facts.unshift(['Program', command, true]);
	if (lastCommand) facts.unshift(['Last command', lastCommand, true]);

	return (
		<div data-studio-failure style={{ color: theme.colors.textMain }}>
			<div data-studio-failure-cause>
				<p className="select-text">{cause}</p>
				<CopyIconButton
					value={report}
					theme={theme}
					title="Copy the full error"
					flash
					testId="agent-error-copy"
				/>
			</div>
			<dl>
				{facts.map(([label, value, code]) => (
					<div key={label}>
						<dt>{label}</dt>
						<dd className={code ? 'font-mono select-text' : 'select-text'}>{value}</dd>
					</div>
				))}
			</dl>
			{output ? (
				<>
					<h3 id="studio-failure-output">Last output</h3>
					<pre
						className="select-text scrollbar-thin"
						tabIndex={0}
						aria-labelledby="studio-failure-output"
						style={{ backgroundColor: theme.colors.bgMain }}
					>
						{output}
					</pre>
				</>
			) : (
				!printed &&
				exitCode !== undefined &&
				!error.failureScreen && (
					<p style={{ color: theme.colors.textDim }}>It printed nothing before it stopped.</p>
				)
			)}
		</div>
	);
}
