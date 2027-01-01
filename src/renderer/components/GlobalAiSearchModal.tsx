import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	ArrowUpRight,
	Bot,
	Globe,
	MessageSquare,
	Search,
	Settings,
	Sparkles,
	Users,
	X,
	FileText,
	Terminal,
} from 'lucide-react';
import type { Theme, Session, SettingsTab } from '../types';
import type { AiSearchResult, AiSearchMatchRef } from '../../shared/selfImprove';
import type { DevServerEntry } from '../../shared/devServer';
import { Modal } from './ui/Modal';
import { Spinner } from './ui/Spinner';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useSessionStore } from '../stores/sessionStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { useModalStore, selectModalData } from '../stores/modalStore';
import { useSettingsStore } from '../stores/settingsStore';
import { gatherRecallCorpus, jumpToRecallHit } from '../services/recall';
import { searchRecall } from '../utils/recallSearch';
import { searchSettings, type SearchableSetting } from './Settings/searchableSettings';
import { navigateToUnifiedTabById } from '../utils/tabHelpers';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { isImeComposing } from '../utils/ime';

interface GlobalAiSearchModalProps {
	theme: Theme;
	onClose: () => void;
	onOpenGroupChat?: (groupChatId: string) => void;
}

type SearchResultItem =
	| {
			kind: 'ask-ai';
			id: string;
			title: string;
			subtitle: string;
	  }
	| {
			kind: 'agent';
			id: string;
			sessionId: string;
			title: string;
			subtitle: string;
			badge?: string;
			isBusy?: boolean;
	  }
	| {
			kind: 'tab';
			id: string;
			sessionId: string;
			tabId: string;
			tabKind: 'ai' | 'browser' | 'file' | 'terminal';
			title: string;
			subtitle: string;
			badge?: string;
	  }
	| {
			kind: 'dev-server';
			id: string;
			sessionId?: string;
			url: string;
			title: string;
			subtitle: string;
	  }
	| {
			kind: 'message';
			id: string;
			agentId: string;
			tabId: string;
			logId: string;
			title: string;
			subtitle: string;
			badge?: string;
	  }
	| {
			kind: 'group-chat';
			id: string;
			groupChatId: string;
			title: string;
			subtitle: string;
	  }
	| {
			kind: 'setting';
			id: string;
			setting: SearchableSetting;
			title: string;
			subtitle: string;
	  };

function matchesTerms(haystack: string, terms: string[]): boolean {
	if (terms.length === 0) return true;
	const lower = haystack.toLowerCase();
	return terms.every((t) => lower.includes(t));
}

function buildWorkspaceContextForAi(
	sessions: readonly Session[],
	devServers: readonly DevServerEntry[],
	topMessageSnippets: readonly { agentName: string; agentId: string; tabId: string; text: string }[]
): string {
	const lines: string[] = [];

	lines.push('AGENTS & OPEN TABS:');
	for (const s of sessions.slice(0, 20)) {
		const aiTabs = (s.aiTabs ?? [])
			.slice(0, 6)
			.map((t) => `[aiTab id="${t.id}" name="${t.name || 'Chat'}"]`)
			.join(', ');
		const browserTabs = (s.browserTabs ?? [])
			.slice(0, 4)
			.map((t) => `[browserTab id="${t.id}" title="${t.title || t.url}" url="${t.url}"]`)
			.join(', ');
		const recentUserMsgs = (s.aiTabs ?? [])
			.flatMap((t) =>
				(t.logs ?? [])
					.filter((l) => l.source === 'user' && l.text)
					.slice(-2)
					.map((l) => l.text.replace(/\s+/g, ' ').slice(0, 100))
			)
			.slice(-3)
			.join(' | ');
		lines.push(
			`- sessionId="${s.id}" name="${s.name}" provider="${s.toolType}" cwd="${s.cwd}" state="${s.state}"` +
				(aiTabs ? ` aiTabs: ${aiTabs}` : '') +
				(browserTabs ? ` browserTabs: ${browserTabs}` : '') +
				(recentUserMsgs ? ` recentPrompts: ${recentUserMsgs}` : '')
		);
	}

	if (devServers.length > 0) {
		lines.push('', 'RUNNING DEV SERVERS:');
		for (const ds of devServers.slice(0, 10)) {
			lines.push(
				`- name="${ds.label || ds.cwd}" url="${ds.localUrl}" port=${ds.port} status="${ds.status}"` +
					(ds.sessionId ? ` sessionId="${ds.sessionId}"` : '')
			);
		}
	}

	if (topMessageSnippets.length > 0) {
		lines.push('', 'RELEVANT CONVERSATION EXCERPTS:');
		for (const msg of topMessageSnippets.slice(0, 12)) {
			lines.push(
				`- agent="${msg.agentName}" sessionId="${msg.agentId}" tabId="${msg.tabId}": ${msg.text.replace(/\s+/g, ' ').slice(0, 260)}`
			);
		}
	}

	return lines.join('\n');
}

export const GlobalAiSearchModal = memo(function GlobalAiSearchModal({
	theme,
	onClose,
	onOpenGroupChat,
}: GlobalAiSearchModalProps) {
	const seededQuery = useModalStore(selectModalData('globalAiSearch'))?.query ?? '';
	const [query, setQuery] = useState(seededQuery);
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [devServers, setDevServers] = useState<DevServerEntry[]>([]);
	const [aiLoading, setAiLoading] = useState(false);
	const [aiResult, setAiResult] = useState<AiSearchResult | null>(null);
	const [aiQueriedFor, setAiQueriedFor] = useState('');

	const inputRef = useRef<HTMLInputElement>(null);
	const requestSeqRef = useRef(0);

	const sessions = useSessionStore((s) => s.sessions);
	const activeSessionId = useSessionStore((s) => s.activeSessionId);
	const groupChats = useGroupChatStore((s) => s.groupChats);
	const encoreFeatures = useSettingsStore((s) => s.encoreFeatures);

	// Fetch active dev servers when modal opens.
	useEffect(() => {
		let cancelled = false;
		const api = (
			window as unknown as { maestro?: { devServer?: { list?: () => Promise<DevServerEntry[]> } } }
		).maestro?.devServer;
		if (api?.list) {
			api
				.list()
				.then((list) => {
					if (!cancelled && Array.isArray(list)) {
						setDevServers(list.filter((s) => s.status === 'running' || s.status === 'starting'));
					}
				})
				.catch(() => {});
		}
		return () => {
			cancelled = true;
		};
	}, []);

	// Gather recall corpus once per modal open for instant message search.
	const recallCorpus = useMemo(() => gatherRecallCorpus(), []);

	const trimmedQuery = query.trim();
	const terms = useMemo(
		() => (trimmedQuery ? trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean) : []),
		[trimmedQuery]
	);

	// Instant local search across agents, tabs, dev servers, messages, group chats, and settings.
	const { items, topMessageSnippets } = useMemo(() => {
		const results: SearchResultItem[] = [];
		const snippets: Array<{ agentName: string; agentId: string; tabId: string; text: string }> = [];

		if (trimmedQuery) {
			results.push({
				kind: 'ask-ai',
				id: 'ask-ai',
				title: `Ask AI: "${trimmedQuery}"`,
				subtitle:
					'Search & synthesize an answer across all agents, tabs, conversations & dev sites',
			});
		}

		// 1. Agents
		const matchingAgents = sessions
			.filter((s) =>
				matchesTerms(`${s.name} ${s.cwd} ${s.toolType} ${getAgentDisplayName(s.toolType)}`, terms)
			)
			.slice(0, trimmedQuery ? 5 : 6);
		for (const s of matchingAgents) {
			results.push({
				kind: 'agent',
				id: `agent:${s.id}`,
				sessionId: s.id,
				title: s.name,
				subtitle: s.cwd,
				badge: getAgentDisplayName(s.toolType),
				isBusy: s.state === 'busy',
			});
		}

		// 2. Running Dev Sites
		const matchingDevServers = devServers
			.filter((ds) => matchesTerms(`${ds.label || ''} ${ds.localUrl} ${ds.cwd} :${ds.port}`, terms))
			.slice(0, 4);
		for (const ds of matchingDevServers) {
			const url = ds.localUrl || (ds.port ? `http://localhost:${ds.port}` : '');
			if (!url) continue;
			results.push({
				kind: 'dev-server',
				id: `dev:${ds.id}`,
				sessionId: ds.sessionId ?? undefined,
				url,
				title: ds.label || `Dev Site :${ds.port}`,
				subtitle: url,
			});
		}

		// 3. Tabs (Browser, AI, File, Terminal) when searching
		if (trimmedQuery) {
			let tabCount = 0;
			for (const s of sessions) {
				if (tabCount >= 6) break;
				for (const bt of s.browserTabs ?? []) {
					if (tabCount >= 6) break;
					if (matchesTerms(`${bt.title || ''} ${bt.url} ${s.name}`, terms)) {
						results.push({
							kind: 'tab',
							id: `btab:${s.id}:${bt.id}`,
							sessionId: s.id,
							tabId: bt.id,
							tabKind: 'browser',
							title: bt.title || bt.url,
							subtitle: `${s.name} · ${bt.url}`,
							badge: 'Browser',
						});
						tabCount++;
					}
				}
				for (const at of s.aiTabs ?? []) {
					if (tabCount >= 6) break;
					if (at.name && matchesTerms(`${at.name} ${s.name}`, terms)) {
						results.push({
							kind: 'tab',
							id: `atab:${s.id}:${at.id}`,
							sessionId: s.id,
							tabId: at.id,
							tabKind: 'ai',
							title: at.name,
							subtitle: s.name,
							badge: 'Tab',
						});
						tabCount++;
					}
				}
				for (const ft of s.filePreviewTabs ?? []) {
					if (tabCount >= 6) break;
					if (matchesTerms(`${ft.name} ${ft.path} ${s.name}`, terms)) {
						results.push({
							kind: 'tab',
							id: `ftab:${s.id}:${ft.id}`,
							sessionId: s.id,
							tabId: ft.id,
							tabKind: 'file',
							title: ft.name,
							subtitle: `${s.name} · ${ft.path}`,
							badge: 'File',
						});
						tabCount++;
					}
				}
			}

			// 4. Conversations / Messages across all agents
			if (trimmedQuery.length >= 2) {
				const recall = searchRecall(recallCorpus, trimmedQuery, { limit: 12 });
				for (const hit of recall.hits.slice(0, 6)) {
					if (!hit.tabId) continue;
					const snippetText = hit.snippet || hit.text.slice(0, 160);
					snippets.push({
						agentName: hit.agentName,
						agentId: hit.agentId,
						tabId: hit.tabId,
						text: hit.text.slice(0, 300),
					});
					results.push({
						kind: 'message',
						id: `msg:${hit.agentId}:${hit.tabId}:${hit.logId}`,
						agentId: hit.agentId,
						tabId: hit.tabId,
						logId: hit.logId,
						title: snippetText.replace(/\s+/g, ' ').slice(0, 110),
						subtitle: `${hit.agentName}${hit.tabName ? ` · ${hit.tabName}` : ''}`,
						badge: hit.speaker === 'user' ? 'You' : 'AI',
					});
				}
			}

			// 5. Group Chats
			for (const gc of groupChats) {
				if (matchesTerms(gc.name, terms)) {
					results.push({
						kind: 'group-chat',
						id: `gc:${gc.id}`,
						groupChatId: gc.id,
						title: gc.name,
						subtitle: `${gc.participants.length} agents`,
					});
				}
			}

			// 6. Settings
			const matchedSettings = searchSettings(trimmedQuery, [], encoreFeatures).slice(0, 4);
			for (const setting of matchedSettings) {
				results.push({
					kind: 'setting',
					id: `setting:${setting.id}`,
					setting,
					title: setting.label,
					subtitle: `Settings → ${setting.tabLabel}`,
				});
			}
		}

		return { items: results, topMessageSnippets: snippets };
	}, [trimmedQuery, terms, sessions, devServers, recallCorpus, groupChats, encoreFeatures]);

	// Clamp selection index whenever results change.
	useEffect(() => {
		setSelectedIndex(0);
	}, [trimmedQuery]);

	const triggerAiSearch = useCallback(async () => {
		const q = trimmedQuery;
		if (!q) return;
		const reqId = ++requestSeqRef.current;
		setAiLoading(true);
		setAiQueriedFor(q);

		const activeSession = sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
		const contextSummary = buildWorkspaceContextForAi(sessions, devServers, topMessageSnippets);

		try {
			const result = await window.maestro.selfImprove.aiSearch({
				query: q,
				cwd: activeSession?.cwd,
				agentType: activeSession?.toolType || 'antigravity',
				contextSummary,
			});
			if (requestSeqRef.current !== reqId) return;
			setAiResult(result);
		} catch (error) {
			if (requestSeqRef.current !== reqId) return;
			setAiResult({
				answer: '',
				matches: [],
				error: error instanceof Error ? error.message : 'AI Search failed',
			});
		} finally {
			if (requestSeqRef.current === reqId) {
				setAiLoading(false);
			}
		}
	}, [trimmedQuery, sessions, activeSessionId, devServers, topMessageSnippets]);

	const jumpToSessionAndTab = useCallback(
		(sessionId: string, tabId?: string, tabKind?: 'ai' | 'browser' | 'file' | 'terminal') => {
			const store = useSessionStore.getState();
			const target = store.sessions.find((s) => s.id === sessionId);
			if (!target) return;
			useGroupChatStore.getState().setActiveGroupChatId(null);
			store.setActiveSessionId(sessionId);
			if (tabId) {
				const resolvedKind =
					tabKind ??
					(target.browserTabs?.some((t) => t.id === tabId)
						? 'browser'
						: target.filePreviewTabs?.some((t) => t.id === tabId)
							? 'file'
							: target.terminalTabs?.some((t) => t.id === tabId)
								? 'terminal'
								: 'ai');
				store.setSessions((prev) =>
					prev.map((s) => {
						if (s.id !== sessionId) return s;
						const res = navigateToUnifiedTabById(s, resolvedKind, tabId);
						return res ? res.session : s;
					})
				);
			}
			onClose();
		},
		[onClose]
	);

	const handleActivateMatchRef = useCallback(
		(match: AiSearchMatchRef) => {
			if (match.groupChatId && onOpenGroupChat) {
				onOpenGroupChat(match.groupChatId);
				onClose();
				return;
			}
			if (match.settingId) {
				useModalStore.getState().openModal('settings', { settingId: match.settingId });
				onClose();
				return;
			}
			if (match.sessionId) {
				jumpToSessionAndTab(match.sessionId, match.tabId);
			}
		},
		[jumpToSessionAndTab, onClose, onOpenGroupChat]
	);

	const handleActivateItem = useCallback(
		(item: SearchResultItem) => {
			if (item.kind === 'ask-ai') {
				void triggerAiSearch();
				return;
			}
			if (item.kind === 'agent') {
				jumpToSessionAndTab(item.sessionId);
				return;
			}
			if (item.kind === 'tab') {
				jumpToSessionAndTab(item.sessionId, item.tabId, item.tabKind);
				return;
			}
			if (item.kind === 'dev-server') {
				if (item.sessionId) {
					const session = useSessionStore.getState().sessions.find((s) => s.id === item.sessionId);
					const matchingBrowserTab = session?.browserTabs?.find((bt) =>
						bt.url.includes(String(new URL(item.url).port || item.url))
					);
					jumpToSessionAndTab(item.sessionId, matchingBrowserTab?.id, 'browser');
				} else {
					window.open(item.url, '_blank', 'noopener,noreferrer');
					onClose();
				}
				return;
			}
			if (item.kind === 'message') {
				void jumpToRecallHit({
					agentId: item.agentId,
					tabId: item.tabId,
					logId: item.logId,
					query: trimmedQuery,
				});
				onClose();
				return;
			}
			if (item.kind === 'group-chat') {
				onOpenGroupChat?.(item.groupChatId);
				onClose();
				return;
			}
			if (item.kind === 'setting') {
				const tab = item.setting.tab.startsWith('plugin-settings:')
					? undefined
					: (item.setting.tab as SettingsTab);
				useModalStore.getState().openModal('settings', {
					tab,
					settingId: item.setting.id,
				});
				onClose();
			}
		},
		[jumpToSessionAndTab, onClose, onOpenGroupChat, triggerAiSearch, trimmedQuery]
	);

	const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (isImeComposing(e.nativeEvent)) return;
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			setSelectedIndex((prev) => (items.length > 0 ? (prev + 1) % items.length : 0));
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			setSelectedIndex((prev) => (items.length > 0 ? (prev - 1 + items.length) % items.length : 0));
		} else if (e.key === 'Enter' && e.shiftKey) {
			e.preventDefault();
			void triggerAiSearch();
		} else if (e.key === 'Enter') {
			e.preventDefault();
			const target = items[selectedIndex];
			if (target) {
				handleActivateItem(target);
			} else if (trimmedQuery) {
				void triggerAiSearch();
			}
		}
	};

	const renderIcon = (item: SearchResultItem) => {
		switch (item.kind) {
			case 'ask-ai':
				return <Sparkles className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />;
			case 'agent':
				return <Bot className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />;
			case 'dev-server':
				return <Globe className="w-4 h-4 shrink-0" style={{ color: theme.colors.success }} />;
			case 'tab':
				if (item.tabKind === 'browser')
					return <Globe className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />;
				if (item.tabKind === 'file')
					return <FileText className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />;
				if (item.tabKind === 'terminal')
					return <Terminal className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />;
				return (
					<MessageSquare className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
				);
			case 'message':
				return (
					<MessageSquare className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
				);
			case 'group-chat':
				return <Users className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />;
			case 'setting':
				return <Settings className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />;
		}
	};

	return (
		<Modal
			theme={theme}
			title="AI Search"
			priority={MODAL_PRIORITIES.QUICK_ACTION}
			onClose={onClose}
			width={680}
			showHeader={false}
			contentClassName="p-0 overflow-hidden flex-1 min-h-0 flex flex-col"
			initialFocusRef={inputRef}
			testId="global-ai-search-modal"
		>
			<div className="flex flex-col max-h-[75vh] overflow-hidden">
				{/* Search Input Bar */}
				<div
					className="flex items-center gap-2.5 px-4 py-3 border-b shrink-0"
					style={{ borderColor: theme.colors.border }}
				>
					<Search className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />
					<input
						ref={inputRef}
						type="text"
						value={query}
						onChange={(e) => {
							setQuery(e.target.value);
							if (!e.target.value.trim()) {
								setAiResult(null);
								setAiQueriedFor('');
							}
						}}
						onKeyDown={handleKeyDown}
						placeholder="Search agents, tabs, conversations, dev sites, settings — or ask AI anything..."
						className="flex-1 bg-transparent outline-none text-sm"
						style={{ color: theme.colors.textMain }}
						data-testid="global-ai-search-input"
					/>
					{query && (
						<button
							type="button"
							onClick={() => {
								setQuery('');
								setAiResult(null);
								setAiQueriedFor('');
								inputRef.current?.focus();
							}}
							className="p-1 rounded hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textDim }}
							title="Clear"
						>
							<X className="w-3.5 h-3.5" />
						</button>
					)}
					<button
						type="button"
						disabled={!trimmedQuery || aiLoading}
						onClick={() => void triggerAiSearch()}
						className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors disabled:opacity-40"
						style={{
							borderColor: `${theme.colors.accent}66`,
							backgroundColor: `${theme.colors.accent}20`,
							color: theme.colors.accentText,
						}}
						title="Ask AI across your workspace (Shift+Enter)"
						data-testid="global-ai-search-ask-btn"
					>
						{aiLoading ? (
							<Spinner size={12} color={theme.colors.accentText} />
						) : (
							<Sparkles className="w-3.5 h-3.5" />
						)}
						<span>Ask AI</span>
					</button>
				</div>

				{/* AI Answer Card (when triggered or loading) */}
				{(aiLoading || aiResult) && (
					<div
						className="px-4 py-3 border-b shrink-0"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: `${theme.colors.accent}10`,
						}}
						data-testid="global-ai-search-answer"
					>
						<div className="flex items-center gap-1.5 text-xs-plus font-semibold uppercase tracking-wide mb-1.5">
							<Sparkles className="w-3 h-3" style={{ color: theme.colors.accent }} />
							<span style={{ color: theme.colors.accentText }}>
								{aiLoading ? `Searching workspace for "${aiQueriedFor}"...` : 'AI Search Answer'}
							</span>
						</div>
						{aiLoading ? (
							<div
								className="flex items-center gap-2 text-xs"
								style={{ color: theme.colors.textDim }}
							>
								<Spinner size={13} color={theme.colors.accent} />
								<span>Analyzing agents, tabs, dev sites, and conversations...</span>
							</div>
						) : aiResult?.error ? (
							<p className="text-xs" style={{ color: theme.colors.error }}>
								{aiResult.error}
							</p>
						) : (
							<>
								<p
									className="text-xs leading-relaxed whitespace-pre-wrap"
									style={{ color: theme.colors.textMain }}
								>
									{aiResult?.answer}
								</p>
								{aiResult && aiResult.matches.length > 0 && (
									<div className="flex flex-wrap gap-1.5 mt-2.5">
										{aiResult.matches.map((match, idx) => (
											<button
												key={`${match.label}-${idx}`}
												type="button"
												onClick={() => handleActivateMatchRef(match)}
												className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs border transition-colors hover:bg-white/10"
												style={{
													borderColor: `${theme.colors.accent}55`,
													backgroundColor: theme.colors.bgSidebar,
													color: theme.colors.textMain,
												}}
												title={match.reason}
											>
												<ArrowUpRight className="w-3 h-3" style={{ color: theme.colors.accent }} />
												<span className="font-medium">{match.label}</span>
											</button>
										))}
									</div>
								)}
							</>
						)}
					</div>
				)}

				{/* Instant Results List */}
				<div className="flex-1 overflow-y-auto py-1.5 scrollbar-thin">
					{!trimmedQuery && (
						<div
							className="px-4 py-1 text-xs-plus font-medium uppercase tracking-wider"
							style={{ color: theme.colors.textDim }}
						>
							Agents & Dev Sites
						</div>
					)}
					{items.length === 0 ? (
						<div className="px-4 py-8 text-center text-xs" style={{ color: theme.colors.textDim }}>
							No local matches. Press <kbd className="px-1 py-0.5 rounded bg-white/10">Enter</kbd>{' '}
							to ask AI across your workspace.
						</div>
					) : (
						items.map((item, idx) => {
							const active = idx === selectedIndex;
							return (
								<button
									key={item.id}
									type="button"
									onMouseEnter={() => setSelectedIndex(idx)}
									onClick={() => handleActivateItem(item)}
									className="w-full px-4 py-2 flex items-center gap-3 text-left transition-colors"
									style={{
										backgroundColor: active ? `${theme.colors.accent}22` : 'transparent',
									}}
								>
									{renderIcon(item)}
									<div className="flex-1 min-w-0">
										<div className="flex items-center gap-2">
											<span
												className="text-xs font-medium truncate"
												style={{ color: theme.colors.textMain }}
											>
												{item.title}
											</span>
											{'badge' in item && item.badge && (
												<span
													className="text-2xs px-1.5 py-0.5 rounded shrink-0"
													style={{
														backgroundColor: theme.colors.bgActivity,
														color: theme.colors.textDim,
													}}
												>
													{item.badge}
												</span>
											)}
										</div>
										<div
											className="text-xs-plus truncate mt-0.5"
											style={{ color: theme.colors.textDim }}
										>
											{item.subtitle}
										</div>
									</div>
								</button>
							);
						})
					)}
				</div>

				{/* Footer */}
				<div
					className="px-4 py-2 border-t flex items-center justify-between text-xs-plus shrink-0"
					style={{
						borderColor: theme.colors.border,
						backgroundColor: theme.colors.bgSidebar,
						color: theme.colors.textDim,
					}}
				>
					<div className="flex items-center gap-3">
						<span>↑↓ Navigate</span>
						<span>↵ Open</span>
						<span>⇧↵ Ask AI</span>
						<span>Esc Close</span>
					</div>
					<button
						type="button"
						onClick={() => {
							onClose();
							useModalStore
								.getState()
								.openModal('recall', trimmedQuery ? { query: trimmedQuery } : undefined);
						}}
						className="hover:underline transition-colors"
						style={{ color: theme.colors.accentText }}
					>
						Deep Search (Recall) →
					</button>
				</div>
			</div>
		</Modal>
	);
});
