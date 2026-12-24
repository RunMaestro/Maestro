import React, { useRef, useCallback, useState, useEffect } from 'react';
import { AlertTriangle, ShieldCheck, Trash2 } from 'lucide-react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal } from './ui/Modal';
import { useSettingsStore } from '../stores/settingsStore';
import {
	checkWorkingDirectoryDeleteSafety,
	type DirectoryDeleteGuardVerdict,
} from '../../shared/ompWorkbench';
import {
	contrastForegroundOn,
	getStatusForeground,
	transparentize,
} from '../../shared/colorContrast';

interface DeleteAgentConfirmModalProps {
	theme: Theme;
	agentName: string;
	workingDirectory: string;
	sessionId?: string;
	isWorktreeChild?: boolean;
	onConfirm: () => void;
	onConfirmAndErase?: () => void;
	onClose: () => void;
}

export function DeleteAgentConfirmModal({
	theme,
	agentName,
	workingDirectory,
	sessionId,
	isWorktreeChild,
	onConfirm,
	onConfirmAndErase,
	onClose,
}: DeleteAgentConfirmModalProps) {
	const confirmButtonRef = useRef<HTMLButtonElement>(null);
	const [confirmationText, setConfirmationText] = useState('');
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const deletePathGuardsEnabled = useSettingsStore((s) => s.ompWorkbenchSettings.deletePathGuards);
	// Core root/home/shared/nested-repo guards are always enforced; only the
	// strict worktree-only deletion rule requires Native Workbench.
	const strictWorktreeGuard = ompWorkbenchEnabled && deletePathGuardsEnabled;
	const effectiveWorktreeFlag = strictWorktreeGuard ? isWorktreeChild : undefined;
	const hasHostDeleteCheck = Boolean(window.maestro?.ompWorkbench?.checkDeletePath);

	const [guardStatus, setGuardStatus] = useState<'idle' | 'checking' | 'ready'>(() =>
		strictWorktreeGuard || hasHostDeleteCheck ? 'checking' : 'ready'
	);
	const [guardVerdict, setGuardVerdict] = useState<DirectoryDeleteGuardVerdict>(() =>
		checkWorkingDirectoryDeleteSafety({
			targetPath: workingDirectory,
			isWorktreeChild: effectiveWorktreeFlag,
		})
	);

	useEffect(() => {
		const syncVerdict = checkWorkingDirectoryDeleteSafety({
			targetPath: workingDirectory,
			isWorktreeChild: effectiveWorktreeFlag,
		});
		setGuardVerdict(syncVerdict);
		if (!syncVerdict.allowed) {
			setGuardStatus('ready');
			return;
		}
		const checkDeletePath = window.maestro?.ompWorkbench?.checkDeletePath;
		if (!checkDeletePath) {
			setGuardStatus('ready');
			if (strictWorktreeGuard) {
				setGuardVerdict({
					allowed: false,
					reason:
						'Could not verify working directory safety with host. Working directory deletion is disabled until safety can be confirmed.',
				});
			}
			return;
		}
		let cancelled = false;
		setGuardStatus('checking');
		void checkDeletePath({
			targetPath: workingDirectory,
			sessionId,
			isWorktreeChild: effectiveWorktreeFlag,
		})
			.then((result) => {
				if (cancelled) return;
				if (result) {
					setGuardVerdict(result);
				} else {
					setGuardVerdict({
						allowed: false,
						reason:
							'Host did not return a working directory safety verdict. Working directory deletion is disabled.',
					});
				}
				setGuardStatus('ready');
			})
			.catch(() => {
				if (cancelled) return;
				setGuardVerdict({
					allowed: false,
					reason:
						'Could not verify working directory safety with host. Working directory deletion is disabled until safety can be confirmed.',
				});
				setGuardStatus('ready');
			});
		return () => {
			cancelled = true;
		};
	}, [strictWorktreeGuard, effectiveWorktreeFlag, workingDirectory, sessionId]);

	const isCheckingGuard = guardStatus === 'checking';
	const canOfferDirectoryErase =
		Boolean(onConfirmAndErase) && !isCheckingGuard && guardVerdict.allowed;
	const isEraseEnabled = canOfferDirectoryErase && confirmationText === agentName;

	const handleConfirm = useCallback(() => {
		onConfirm();
		onClose();
	}, [onConfirm, onClose]);

	const handleConfirmAndErase = useCallback(() => {
		if (!onConfirmAndErase) return;
		onConfirmAndErase();
		onClose();
	}, [onConfirmAndErase, onClose]);

	// Stop Enter key propagation to prevent parent handlers from triggering after modal closes
	const handleKeyDown = (e: React.KeyboardEvent, action: () => void) => {
		if (e.key === 'Enter') {
			e.stopPropagation();
			action();
		}
	};

	return (
		<Modal
			theme={theme}
			title="Confirm Delete"
			// Reachable by right-clicking any Left Bar row, so the agent being
			// deleted is often not the highlighted one. The body names it, but a
			// destructive confirm should say what it targets in the header too.
			subtitle={agentName}
			priority={MODAL_PRIORITIES.CONFIRM}
			onClose={onClose}
			headerIcon={<Trash2 className="w-4 h-4" style={{ color: theme.colors.error }} />}
			width={540}
			zIndex={10000}
			initialFocusRef={confirmButtonRef}
			footer={
				<div className="flex gap-2 w-full flex-nowrap">
					<button
						type="button"
						onClick={onClose}
						onKeyDown={(e) => handleKeyDown(e, onClose)}
						className="px-3 py-1.5 rounded border hover:bg-white/5 transition-colors outline-none focus:ring-2 focus:ring-offset-1 text-xs whitespace-nowrap mr-auto"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						Cancel
					</button>
					<button
						ref={confirmButtonRef}
						type="button"
						onClick={handleConfirm}
						onKeyDown={(e) => handleKeyDown(e, handleConfirm)}
						className="px-3 py-1.5 rounded transition-colors outline-none focus:ring-2 focus:ring-offset-1 text-xs whitespace-nowrap"
						style={{
							backgroundColor: transparentize(theme.colors.error, theme.colors.bgSidebar, 0.6),
							color: contrastForegroundOn(
								transparentize(theme.colors.error, theme.colors.bgSidebar, 0.6),
								theme.colors
							),
						}}
					>
						Agent Only
					</button>
					{canOfferDirectoryErase && (
						<button
							type="button"
							onClick={isEraseEnabled ? handleConfirmAndErase : undefined}
							onKeyDown={
								isEraseEnabled ? (e) => handleKeyDown(e, handleConfirmAndErase) : undefined
							}
							disabled={!isEraseEnabled}
							className={`px-3 py-1.5 rounded transition-colors outline-none focus:ring-2 focus:ring-offset-1 text-xs whitespace-nowrap ${
								!isEraseEnabled ? 'opacity-50 cursor-not-allowed' : ''
							}`}
							style={{
								backgroundColor: theme.colors.error,
								color: getStatusForeground(theme.colors, 'error'),
							}}
						>
							Agent + Working Directory
						</button>
					)}
				</div>
			}
		>
			<div className="flex gap-4">
				<div
					className="flex-shrink-0 p-2 rounded-full h-fit"
					style={{ backgroundColor: `${theme.colors.error}20` }}
				>
					<AlertTriangle className="w-5 h-5" style={{ color: theme.colors.error }} />
				</div>
				<div className="space-y-3 min-w-0 flex-1">
					<p className="leading-relaxed" style={{ color: theme.colors.textMain }}>
						<strong style={{ color: theme.colors.warning }}>Danger:</strong> You are about to delete
						the agent "{agentName}". This action cannot be undone.
					</p>
					{onConfirmAndErase &&
						(canOfferDirectoryErase ? (
							<>
								<p className="text-sm leading-relaxed" style={{ color: theme.colors.textDim }}>
									<strong>Agent + Working Directory</strong> will also move the working directory to
									the trash:
								</p>
								<code
									className="block text-xs px-2 py-1 rounded break-all"
									style={{
										backgroundColor: theme.colors.bgActivity,
										color: theme.colors.textDim,
										border: `1px solid ${theme.colors.border}`,
									}}
								>
									{workingDirectory}
								</code>
								<p className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
									Enter agent name below to enable working directory deletion:
								</p>
								<input
									type="text"
									value={confirmationText}
									onChange={(e) => setConfirmationText(e.target.value)}
									placeholder=""
									className="block w-full text-sm px-3 py-2 rounded outline-none focus:ring-2 focus:ring-offset-1"
									style={{
										backgroundColor: theme.colors.bgMain,
										color: theme.colors.textMain,
										border: `1px solid ${theme.colors.border}`,
									}}
									aria-label="Confirm agent name"
								/>
							</>
						) : (
							<div
								data-testid="delete-directory-guard-banner"
								className="rounded-lg border p-3 space-y-1.5 text-xs"
								style={{
									backgroundColor: `${theme.colors.success}12`,
									borderColor: `${theme.colors.success}44`,
									color: theme.colors.textMain,
								}}
							>
								<div
									className="flex items-center gap-1.5 font-semibold"
									style={{ color: theme.colors.success }}
								>
									<ShieldCheck className="w-4 h-4 shrink-0" />
									<span>
										{isCheckingGuard
											? 'Verifying working directory safety with host...'
											: 'Working directory protected (files on disk will not be touched)'}
									</span>
								</div>
								<code
									className="block px-2 py-1 rounded break-all"
									style={{
										backgroundColor: theme.colors.bgActivity,
										color: theme.colors.textDim,
										border: `1px solid ${theme.colors.border}`,
									}}
								>
									{workingDirectory}
								</code>
								{guardVerdict.reason && (
									<p style={{ color: theme.colors.textDim }}>{guardVerdict.reason}</p>
								)}
							</div>
						))}
				</div>
			</div>
		</Modal>
	);
}
