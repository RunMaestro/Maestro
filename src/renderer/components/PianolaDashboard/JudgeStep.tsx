/**
 * The step after the rules: questions no rule fits may be answered from the user's
 * decision profile. The one place that says when that happens, and switches it off.
 */

import { useState } from 'react';
import { judgeInUse } from '../../../shared/pianola/judge-answers';
import type { PianolaProfiles } from '../../../shared/pianola/storage';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { PnlButton } from './controls';
import type { StoppedChat } from './needs';
import type { PianolaSupervisorState } from './usePianolaSupervisor';

const folder = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function JudgeStep({
	theme,
	supervisor,
	judgeName,
	down,
}: {
	theme: Theme;
	supervisor: Pick<PianolaSupervisorState, 'judge' | 'setJudgeAnswers' | 'canConfigure'>;
	/** The agent that judges, by name. */
	judgeName: string;
	/** It is in use but cannot work right now. */
	down?: StoppedChat;
}) {
	const { judge, setJudgeAnswers, canConfigure } = supervisor;
	const [saving, setSaving] = useState(false);
	const [profiles, setProfiles] = useState<PianolaProfiles | string | null>(null);
	const inUse = judgeInUse(judge) && !down;
	const allow = (allowed: boolean): void => {
		setSaving(true);
		void setJudgeAnswers(allowed).finally(() => setSaving(false));
	};
	const saved = judge.everywhere || judge.projects.length > 0;
	const where = judge.everywhere ? '' : ` in ${judge.projects.map(folder).join(', ')}`;
	return (
		<li data-does={inUse ? 'judge' : undefined} data-off={!inUse || undefined}>
			<div className="pnl-rule">
				<div className="pnl-rule-text">
					<div className="font-medium">
						{inUse
							? `No rule fits: ${judgeName} may answer${where}`
							: 'No rule fits: the question comes to you'}
					</div>
					<div className="pnl-soft">
						{down
							? `${down.signedOut ? `${down.provider} is signed out` : `${judgeName} stopped on an error`}, so every question no rule fits comes to you until that is fixed.`
							: !judge.allowed
								? 'Switched off. Every question no rule fits comes to you.'
								: saved
									? `${judgeName} reads your decision profile, a saved summary of how you tend to answer. If that makes the answer clear, it replies by itself. If not, or after a minute, the question comes to you.`
									: 'Not in use yet. Pianola could answer some of these itself, but only from a decision profile: a summary of how you tend to answer. It drafts one from the questions you answer here and offers it on this page. Nothing changes until you accept it.'}
					</div>
					{saved && (
						<details
							className="pnl-more"
							onToggle={(event) => {
								if (event.currentTarget.open)
									void window.maestro.pianola
										.getProfiles()
										.then(setProfiles, (error: unknown) => setProfiles(ipcErrorMessage(error)));
							}}
						>
							<summary>Read your decision profile</summary>
							{typeof profiles === 'string' ? (
								<p className="pnl-soft">It could not be read. {profiles}</p>
							) : (
								profiles && (
									<div className="pnl-profile">
										{[
											...(profiles.global ? [['Everywhere', profiles.global.profile]] : []),
											...Object.entries(profiles.projects).map(([path, entry]) => [
												folder(path),
												entry.profile,
											]),
										].map(([name, text]) => (
											<div key={name}>
												<div className="font-medium">{name}</div>
												<pre>{text}</pre>
											</div>
										))}
									</div>
								)
							)}
						</details>
					)}
				</div>
				<div className="pnl-rule-tools">
					{judge.allowed && !saved ? (
						// A switch that is on would claim something is judged.
						<PnlButton kind="quiet" disabled={saving} onClick={() => allow(false)}>
							Never judge
						</PnlButton>
					) : (
						<ToggleSwitch
							theme={theme}
							checked={judge.allowed}
							disabled={saving || (!judge.allowed && !canConfigure)}
							ariaLabel="Let questions no rule fits be answered from your decision profile"
							onChange={allow}
						/>
					)}
				</div>
			</div>
		</li>
	);
}
