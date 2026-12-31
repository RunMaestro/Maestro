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
	MessageCircle,
} from 'lucide-react';
import { openOrCreateQuickChat } from '../utils/quickChat';
import { GhostIconButton } from './ui/GhostIconButton';
import type { Theme, Shortcut } from '../types';
import { useClickOutside } from '../hooks';
import {
	FuturisticWarpBackdrop,
	type WandTipState,
} from './NewInstanceModal/FuturisticWarpBackdrop';
import { InteractiveConductorWand } from './InteractiveConductorWand';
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
	const wandTipRef = useRef<WandTipState | null>(null);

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
				style={{
					borderColor: theme.colors.border,
					backgroundColor: theme.colors.bgSidebar,
					backgroundImage:
						theme.mode === 'light'
							? undefined
							: 'linear-gradient(180deg, rgba(139, 92, 246, 0.05) 0%, rgba(139, 92, 246, 0) 100%)',
				}}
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
				<FuturisticWarpBackdrop
					accentColor={theme.colors.accent}
					contained
					wandTipRef={wandTipRef}
					interactiveMouse
				/>

				<div className="relative z-10 flex flex-col items-center text-center max-w-xl">
					<InteractiveConductorWand wandTipRef={wandTipRef} />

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
							opacity: 0.88,
							textShadow: '0 1px 16px rgba(0, 0, 0, 0.85)',
						}}
					>
						Home of the Recursive Self Improvement Loop
					</p>

					{/* Action Buttons - Create Project Agent + Quick Chat scratchpad */}
					<div className="flex flex-wrap items-center justify-center gap-3 mt-8">
						<button
							onClick={onNewAgent}
							className="flex items-center justify-center gap-3 px-8 py-4 rounded-xl text-base font-bold text-white transition-all hover:scale-[1.03] hover:brightness-110 active:scale-[0.99] min-w-[220px] border"
							style={{
								background: 'linear-gradient(135deg, #7c3aed 0%, #9333ea 52%, #c026d3 100%)',
								borderColor: 'rgba(196, 181, 253, 0.45)',
								boxShadow:
									'0 0 28px rgba(147, 51, 234, 0.55), 0 0 56px rgba(0, 240, 255, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.28)',
							}}
						>
							<Bot className="w-5 h-5" />
							Create your first agent
						</button>
						<button
							type="button"
							onClick={() => void openOrCreateQuickChat()}
							className="flex items-center justify-center gap-2.5 px-6 py-4 rounded-xl text-base font-semibold transition-all hover:scale-[1.02] hover:bg-white/10 active:scale-[0.99] border"
							style={{
								backgroundColor: 'rgba(15, 23, 42, 0.55)',
								backdropFilter: 'blur(10px)',
								borderColor: 'rgba(196, 181, 253, 0.32)',
								color: theme.colors.textMain,
							}}
						>
							<MessageCircle className="w-4 h-4" style={{ color: theme.colors.accent }} />
							Quick Chat
						</button>
					</div>

					<PluginUiItemsSlot surface="emptyState" className="mt-4 justify-center" />
				</div>
			</div>
		</div>
	);
}
