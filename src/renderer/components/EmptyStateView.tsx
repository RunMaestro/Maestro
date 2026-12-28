import { useState, useRef, useEffect } from 'react';
import { Wordmark } from './ui/Wordmark';
import {
	Wand2,
	Bot,
	Menu,
	Settings,
	HelpCircle,
	Info,
	RefreshCw,
	Compass,
	Globe,
	BookOpen,
	ExternalLink,
} from 'lucide-react';
import { GhostIconButton } from './ui/GhostIconButton';
import type { Theme, Shortcut } from '../types';
import { useClickOutside } from '../hooks';
import maestroWandIcon from '../assets/icon-wand.png';
import { FuturisticWarpBackdrop } from './NewInstanceModal/FuturisticWarpBackdrop';
import { buildMaestroUrl } from '../utils/buildMaestroUrl';
import { openUrl } from '../utils/openUrl';
import { PluginUiItemsSlot } from './plugins/PluginUiItemsSlot';
import { elevatedSurfaceStyle } from '../utils/elevatedSurface';
import { ShortcutHint } from './ui/ShortcutHint';

interface EmptyStateViewProps {
	theme: Theme;
	shortcuts: Record<string, Shortcut>;
	onNewAgent: () => void;
	onOpenWizard: () => void;
	onOpenSettings: () => void;
	onOpenShortcutsHelp: () => void;
	onOpenAbout: () => void;
	onCheckForUpdates: () => void;
	onStartTour?: () => void;
}

export function EmptyStateView({
	theme,
	shortcuts,
	onNewAgent,
	onOpenWizard,
	onOpenSettings,
	onOpenShortcutsHelp,
	onOpenAbout,
	onCheckForUpdates,
	onStartTour,
}: EmptyStateViewProps) {
	const [menuOpen, setMenuOpen] = useState(false);
	const menuRef = useRef<HTMLDivElement>(null);

	// Close menu when clicking outside
	useClickOutside(menuRef, () => setMenuOpen(false), menuOpen);

	// Close menu on Escape
	useEffect(() => {
		const handleEscKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape' && menuOpen) {
				setMenuOpen(false);
				e.preventDefault();
				e.stopPropagation();
			}
		};
		if (menuOpen) {
			document.addEventListener('keydown', handleEscKey);
			return () => document.removeEventListener('keydown', handleEscKey);
		}
	}, [menuOpen]);

	return (
		<div className="flex-1 flex flex-col" style={{ backgroundColor: theme.colors.bgMain }}>
			{/* Top Bar */}
			<div
				className="relative z-20 h-16 border-b flex items-center justify-between px-4 shrink-0"
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgSidebar }}
			>
				{/* Left: Logo and Name */}
				<div className="flex items-center gap-2">
					<Wand2 className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<Wordmark as="h1" className="text-lg" style={{ color: theme.colors.textMain }} />
				</div>

				{/* Right: Hamburger Menu */}
				<div className="relative" ref={menuRef}>
					<GhostIconButton
						onClick={() => setMenuOpen(!menuOpen)}
						padding="p-2"
						title="Menu"
						color={theme.colors.textDim}
					>
						<Menu className="w-5 h-5" />
					</GhostIconButton>

					{/* Menu Overlay */}
					{menuOpen && (
						<div
							className="absolute top-full right-0 mt-2 w-[22rem] rounded-lg z-50 overflow-hidden"
							style={{
								...elevatedSurfaceStyle(theme),
							}}
						>
							<div className="p-1">
								<button
									onClick={() => {
										onOpenWizard();
										setMenuOpen(false);
									}}
									className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
								>
									<Wand2 className="w-5 h-5" style={{ color: theme.colors.accent }} />
									<div className="flex-1">
										<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
											New Agent Wizard
										</div>
										<div className="text-xs" style={{ color: theme.colors.textDim }}>
											Get started with AI
										</div>
									</div>
									<ShortcutHint theme={theme} keys={shortcuts.openWizard?.keys ?? []} size="md" />
								</button>

								{onStartTour && (
									<button
										onClick={() => {
											onStartTour();
											setMenuOpen(false);
										}}
										className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
									>
										<Compass className="w-5 h-5" style={{ color: theme.colors.accent }} />
										<div className="flex-1">
											<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
												Take a Tour
											</div>
											<div className="text-xs" style={{ color: theme.colors.textDim }}>
												Learn the interface
											</div>
										</div>
									</button>
								)}

								<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />

								<button
									onClick={() => {
										onOpenSettings();
										setMenuOpen(false);
									}}
									className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
								>
									<Settings className="w-5 h-5" style={{ color: theme.colors.textDim }} />
									<div className="flex-1">
										<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
											Settings
										</div>
									</div>
									<ShortcutHint theme={theme} keys={shortcuts.settings?.keys ?? []} size="md" />
								</button>

								<button
									onClick={() => {
										onOpenShortcutsHelp();
										setMenuOpen(false);
									}}
									className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
								>
									<HelpCircle className="w-5 h-5" style={{ color: theme.colors.textDim }} />
									<div className="flex-1">
										<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
											Keyboard Shortcuts
										</div>
									</div>
									<ShortcutHint theme={theme} keys={shortcuts.help?.keys ?? []} size="md" />
								</button>

								<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />

								<button
									onClick={() => {
										onCheckForUpdates();
										setMenuOpen(false);
									}}
									className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
								>
									<RefreshCw className="w-5 h-5" style={{ color: theme.colors.textDim }} />
									<div className="flex-1">
										<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
											Check for Updates
										</div>
										<div className="text-xs" style={{ color: theme.colors.textDim }}>
											Get the latest version
										</div>
									</div>
								</button>

								<button
									onClick={() => {
										openUrl(buildMaestroUrl('https://runmaestro.ai'));
										setMenuOpen(false);
									}}
									className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
								>
									<Globe className="w-5 h-5" style={{ color: theme.colors.textDim }} />
									<div className="flex-1">
										<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
											Maestro Website
										</div>
										<div className="text-xs" style={{ color: theme.colors.textDim }}>
											Visit runmaestro.ai
										</div>
									</div>
									<ExternalLink className="w-4 h-4" style={{ color: theme.colors.textDim }} />
								</button>

								<button
									onClick={() => {
										openUrl(buildMaestroUrl('https://docs.runmaestro.ai'));
										setMenuOpen(false);
									}}
									className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
								>
									<BookOpen className="w-5 h-5" style={{ color: theme.colors.textDim }} />
									<div className="flex-1">
										<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
											Documentation
										</div>
										<div className="text-xs" style={{ color: theme.colors.textDim }}>
											See usage docs on docs.runmaestro.ai
										</div>
									</div>
									<ExternalLink className="w-4 h-4" style={{ color: theme.colors.textDim }} />
								</button>

								<button
									onClick={() => {
										onOpenAbout();
										setMenuOpen(false);
									}}
									className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
								>
									<Info className="w-5 h-5" style={{ color: theme.colors.textDim }} />
									<div className="flex-1">
										<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
											About Maestro
										</div>
										<div className="text-xs" style={{ color: theme.colors.textDim }}>
											Version, Credits, Stats
										</div>
									</div>
								</button>
							</div>
						</div>
					)}
				</div>
			</div>

			{/* Main Content: Futuristic Centered Empty State */}
			<div className="relative flex-1 flex flex-col items-center justify-center px-4 overflow-hidden">
				<FuturisticWarpBackdrop accentColor={theme.colors.accent} contained />

				<div className="relative z-10 flex flex-col items-center text-center max-w-xl">
					<img
						src={maestroWandIcon}
						alt="Maestro"
						className="w-20 h-20 mb-6 rounded-2xl"
						style={{
							boxShadow: `0 0 36px rgba(0, 240, 255, 0.35), 0 0 70px rgba(192, 64, 255, 0.35)`,
						}}
					/>

					<h1
						className="text-3xl font-bold tracking-tight mb-3"
						style={{
							color: theme.colors.textMain,
							textShadow: '0 2px 24px rgba(0, 240, 255, 0.28)',
						}}
					>
						Welcome to Maestro
					</h1>

					<p
						className="text-base font-medium tracking-wide"
						style={{
							color: theme.colors.textMain,
							opacity: 0.85,
							textShadow: '0 1px 16px rgba(0, 0, 0, 0.85)',
						}}
					>
						Home of the Recursive Self Improvement Loop
					</p>

					{/* Action Button */}
					<div className="flex items-center justify-center mt-8">
						<button
							onClick={onNewAgent}
							className="flex items-center justify-center gap-3 px-8 py-4 rounded-lg text-base font-bold transition-transform hover:scale-[1.02] hover:opacity-95 min-w-[200px]"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
								boxShadow: `0 0 28px ${theme.colors.accent}55, 0 8px 32px rgba(0, 0, 0, 0.5)`,
							}}
						>
							<Bot className="w-5 h-5" />
							Create your first agent
						</button>
					</div>

					<PluginUiItemsSlot surface="emptyState" className="mt-4 justify-center" />
				</div>
			</div>
		</div>
	);
}
