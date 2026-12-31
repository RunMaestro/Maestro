import React, { useRef, useCallback, useMemo } from 'react';
import { AlertTriangle, Trash2 } from 'lucide-react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal } from './ui/Modal';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';

function normalizeDirForGuard(dir: string): string {
	return dir.trim().replace(/[\\/]+$/, '');
}

function isProtectedWorkingDirectory(
	workingDirectory: string,
	defaultWorkingFolder: string,
	sessions: ReadonlyArray<{ cwd?: string }>
): boolean {
	const norm = normalizeDirForGuard(workingDirectory);
	if (!norm) return true;
	// Root paths (POSIX "/" or Windows drive root "C:")
	if (norm === '/' || /^[A-Za-z]:$/.test(norm)) return true;
	// System temp or home-level directories
	const lower = norm.toLowerCase();
	if (
		lower === '/tmp' ||
		lower === '/var/tmp' ||
		lower === '/users' ||
		lower === '/home' ||
		/^\/(?:users|home)\/[^/]+$/i.test(norm) ||
		/^[a-z]:\\users\\[^\\]+$/i.test(norm) ||
		lower.endsWith('/maestro-quick-chat') ||
		lower.endsWith('\\maestro-quick-chat')
	) {
		return true;
	}
	// Never trash the configured base working folder itself (e.g. ~/Maestro)
	const normBase = normalizeDirForGuard(defaultWorkingFolder);
	if (normBase && (norm === normBase || norm.endsWith(`/${normBase.replace(/^~\//, '')}`))) {
		return true;
	}
	// Never trash a directory shared by multiple agents
	const sharingCount = sessions.filter((s) => s.cwd && normalizeDirForGuard(s.cwd) === norm).length;
	if (sharingCount > 1) return true;
	return false;
}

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
	onConfirm,
	onConfirmAndErase,
	onClose,
}: DeleteAgentConfirmModalProps) {
	const confirmButtonRef = useRef<HTMLButtonElement>(null);
	const sessions = useSessionStore((s) => s.sessions);
	const defaultWorkingFolder = useSettingsStore((s) => s.defaultWorkingFolder);
	const canEraseDirectory = useMemo(
		() => !isProtectedWorkingDirectory(workingDirectory, defaultWorkingFolder, sessions),
		[workingDirectory, defaultWorkingFolder, sessions]
	);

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
							backgroundColor: `${theme.colors.error}99`,
							color: '#ffffff',
						}}
					>
						Agent Only
					</button>
					{canEraseDirectory && onConfirmAndErase && (
						<button
							type="button"
							onClick={handleConfirmAndErase}
							onKeyDown={(e) => handleKeyDown(e, handleConfirmAndErase)}
							className="px-3 py-1.5 rounded transition-colors outline-none focus:ring-2 focus:ring-offset-1 text-xs whitespace-nowrap hover:brightness-110"
							style={{
								backgroundColor: theme.colors.error,
								color: '#ffffff',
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
				<div className="space-y-3">
					<p className="leading-relaxed" style={{ color: theme.colors.textMain }}>
						<strong style={{ color: theme.colors.warning }}>Danger:</strong> You are about to delete
						the agent "{agentName}". This action cannot be undone.
					</p>
					<p className="text-sm leading-relaxed" style={{ color: theme.colors.textDim }}>
						<strong>Agent + Working Directory</strong> will also move the working directory to the
						trash:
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
				</div>
			</div>
		</Modal>
	);
}
