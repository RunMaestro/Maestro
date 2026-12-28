/** One notice per file Pianola cannot read: which one, what stops working, and a way back. */

import { useCallback, useEffect, useState } from 'react';
import type { PianolaDamagedFile, PianolaFileId } from '../../../main/pianola/pianola-files';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { isWebDesktop } from '../../utils/runtimeContext';
import { ConfirmDialog, Notice, PnlButton } from './controls';
import { describeFailure } from './failure';
import { usePianolaFeedStore } from './usePianolaFeed';

/**
 * What is in each file and what starting it anew means. Where questions go meanwhile
 * depends on everything at once, so only the header says that.
 */
const FILES: Record<PianolaFileId, { what: string; holds: string; anew: string }> = {
	rules: {
		what: 'Your rules cannot be read',
		holds: 'This file holds the rules you wrote.',
		anew: 'You start with no rules and write them again.',
	},
	decisions: {
		what: 'The history cannot be read',
		holds: 'This file holds every question and answer so far.',
		anew: 'You start with an empty history, and watching is paused so nothing is answered twice. Press Resume when you are ready. Questions from before are not picked up again.',
	},
	watching: {
		what: 'The list of watched agents cannot be read',
		holds: 'This file holds which agents you chose.',
		anew: 'You start with no agents chosen, and pick them again.',
	},
	profiles: {
		what: 'Your decision profile cannot be read',
		holds: 'This file holds the summary of how you tend to answer.',
		anew: 'You start without a decision profile.',
	},
	suggestions: {
		what: 'The suggested rules cannot be read',
		holds: 'This file holds suggestions only. Your own rules are in another one.',
		anew: 'Suggestions start over. Your own rules are not touched.',
	},
	plans: {
		what: 'The task plans cannot be read',
		holds: 'This file holds the planned tasks of your programs.',
		anew: 'The plans in it are gone from Pianola until you bring the file back.',
	},
	programs: {
		what: 'The programs cannot be read',
		holds: 'This file holds your programs.',
		anew: 'The programs in it are gone from Pianola until you bring the file back.',
	},
	asks: {
		what: 'The decisions your programs asked for cannot be read',
		holds: 'This file holds those requests.',
		anew: 'Those requests are gone from Pianola until you bring the file back.',
	},
};

/** Files that cannot be read right now. Asks again whenever `signal` changes. */
export function useDamagedFiles(signal: unknown): {
	files: readonly PianolaDamagedFile[];
	check: () => Promise<void>;
} {
	const files = usePianolaFeedStore((state) => state.damaged);
	const check = useCallback(async () => {
		// A failed check adds nothing: the read that failed already says so.
		const damaged = await window.maestro.pianola.getDamagedFiles().catch(() => []);
		usePianolaFeedStore.setState({ damaged });
	}, []);
	useEffect(() => {
		void check();
	}, [check, signal]);
	return { files, check };
}

export function DamagedFiles({
	theme,
	files,
	canRepair,
	onChanged,
}: {
	theme: Theme;
	files: readonly PianolaDamagedFile[];
	/** The host accepts repairs from this window. */
	canRepair: boolean;
	onChanged: () => void;
}) {
	const [repairing, setRepairing] = useState<PianolaDamagedFile | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [backup, setBackup] = useState<string | null>(null);
	const setAside = async (file: PianolaDamagedFile): Promise<void> => {
		setError(null);
		try {
			setBackup((await window.maestro.pianola.setAsideFile(file.id)).backup);
		} catch (cause) {
			setError(describeFailure('Nothing was changed', ipcErrorMessage(cause)).message);
		}
		onChanged();
	};
	if (files.length === 0 && !error && !backup) return null;
	return (
		<div className="mb-5">
			{files.map((file) => (
				<Notice
					key={file.id}
					tone="error"
					action={
						<div className="pnl-actions">
							{!isWebDesktop() && (
								<PnlButton onClick={() => void window.maestro.shell.showItemInFolder(file.path)}>
									Open folder
								</PnlButton>
							)}
							{file.canSetAside && canRepair && (
								<PnlButton kind="primary" onClick={() => setRepairing(file)}>
									Back up and start fresh
								</PnlButton>
							)}
							<PnlButton kind="quiet" onClick={onChanged}>
								Try again
							</PnlButton>
						</div>
					}
				>
					<strong className="font-semibold">{FILES[file.id].what}.</strong> {FILES[file.id].holds}
					<div className="pnl-file">{file.path}</div>
					<details className="pnl-more">
						<summary>Details</summary>
						<code className="pnl-detail">{file.error}</code>
					</details>
				</Notice>
			))}
			{error && <Notice tone="error">{error}</Notice>}
			{backup && (
				<Notice
					tone="accent-color"
					action={
						<PnlButton kind="quiet" onClick={() => setBackup(null)}>
							Close
						</PnlButton>
					}
				>
					The damaged file is still in its folder, now called {backup}.
				</Notice>
			)}
			{repairing && (
				<ConfirmDialog
					theme={theme}
					title={`Back up ${repairing.name} and start fresh?`}
					confirm="Back up and start fresh"
					onConfirm={() => void setAside(repairing)}
					onClose={() => setRepairing(null)}
				>
					{`The file is renamed and stays in its folder, so you can still repair it by hand. ${FILES[repairing.id].anew}`}
				</ConfirmDialog>
			)}
		</div>
	);
}
