import { useEffect, useId, useState } from 'react';
import { AlertTriangle, Check, ShieldCheck } from 'lucide-react';
import type { Session, Theme } from '../types';
import type { GoalVerifyResult } from '../../shared/goalDriven/types';
import { describeGoalVerifyTest } from '../../shared/goalDriven/goalVerification';
import { cancelVerifyCommand, runVerifyCommand } from '../services/goalVerify';
import { hostedTargetOf } from '../services/hostedTurns';
import { FormInput } from './ui/FormInput';
import { Spinner } from './ui/Spinner';

interface GoalVerifyCommandFieldProps {
	theme: Theme;
	/** The agent the run belongs to. Test runs the command as this agent would. */
	agent: Session | undefined;
	value: string;
	onChange: (value: string) => void;
	/** The run persists for a set time, so a passing check does not end it. */
	isPersisting?: boolean;
}

/**
 * The Verify Command field of the Goal-Driven tab: the one part of a goal run's
 * finish line that Maestro enforces. Test runs it before launch, where a
 * failure is the expected answer.
 */
export function GoalVerifyCommandField({
	theme,
	agent,
	value,
	onChange,
	isPersisting = false,
}: GoalVerifyCommandFieldProps) {
	const inputId = useId();
	const [testing, setTesting] = useState(false);
	const [result, setResult] = useState<GoalVerifyResult | null>(null);
	const [showOutput, setShowOutput] = useState(false);
	const testKey = `test:${agent?.id}`;
	const command = value.trim();
	// Its directory is on the host's disk, so a test from here would check the wrong files.
	const isHosted = !!agent && !!hostedTargetOf(agent);

	// Closing the dialog, or pressing Go, ends a test that is still running.
	useEffect(() => () => cancelVerifyCommand(testKey), [testKey]);

	const handleChange = (next: string) => {
		cancelVerifyCommand(testKey);
		setResult(null);
		onChange(next);
	};

	const handleTest = async () => {
		if (!agent || !command || testing || isHosted) return;
		setTesting(true);
		setResult(null);
		setShowOutput(false);
		// Null when it was cancelled, which leaves nothing to report.
		setResult(await runVerifyCommand(testKey, agent, command));
		setTesting(false);
	};

	const verdict = result && describeGoalVerifyTest(result);
	const verdictColor = verdict?.tone === 'expected' ? theme.colors.success : theme.colors.warning;
	const VerdictIcon = verdict?.tone === 'expected' ? Check : AlertTriangle;

	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center gap-2">
				<ShieldCheck className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
				<label
					htmlFor={inputId}
					className="text-xs font-bold uppercase"
					style={{ color: theme.colors.textDim }}
				>
					Verify Command
				</label>
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					(optional)
				</span>
			</div>
			<p className="text-xs" style={{ color: theme.colors.textDim }}>
				{isPersisting
					? 'Maestro runs this each time the agent says it is done, and gives the agent the result. When the time is up, the last result decides: exit code 0 ends the run as completed.'
					: 'Maestro runs this when the agent says it is done. Exit code 0 ends the run. Anything else sends it back to work.'}
			</p>
			<FormInput
				theme={theme}
				id={inputId}
				value={value}
				onChange={handleChange}
				onSubmit={handleTest}
				placeholder="e.g. npm run lint && npm test"
				monospace
				addon={
					<button
						type="button"
						onClick={testing ? () => cancelVerifyCommand(testKey) : handleTest}
						disabled={!agent || !command || isHosted}
						className="flex items-center gap-1.5 px-3 rounded border text-xs font-medium whitespace-nowrap transition-colors hover:bg-white/5 disabled:opacity-50 disabled:cursor-not-allowed"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						title={
							isHosted
								? 'This agent runs on its host. Test the command there: maestro-cli goal-verify'
								: testing
									? 'Stop the test'
									: 'Run the command now, before launch'
						}
					>
						{testing && <Spinner size={12} />}
						{testing ? 'Cancel' : 'Test'}
					</button>
				}
			/>
			{result && verdict && (
				<div
					role="status"
					className="flex items-center gap-1.5 text-xs"
					style={{ color: verdictColor }}
				>
					<VerdictIcon className="w-3.5 h-3.5 shrink-0" />
					<span>{verdict.message}</span>
					{result.output && (
						<button
							type="button"
							onClick={() => setShowOutput((shown) => !shown)}
							className="underline whitespace-nowrap"
							style={{ color: theme.colors.textDim }}
						>
							{showOutput ? 'Hide output' : 'Show output'}
						</button>
					)}
				</div>
			)}
			{result && showOutput && (
				<pre
					className="max-h-40 overflow-auto p-2 rounded border font-mono text-xs whitespace-pre-wrap break-words"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
				>
					{result.output}
				</pre>
			)}
		</div>
	);
}
