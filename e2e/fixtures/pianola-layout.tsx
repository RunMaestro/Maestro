import { createRoot } from 'react-dom/client';
import { PianolaDashboard } from '../../src/renderer/components/PianolaDashboard/PianolaDashboard';
import { useUIStore } from '../../src/renderer/stores/uiStore';
import type { MemoryRequest, MemoryState } from '../../src/shared/pianola/memory';
import { NO_ATTENTION } from '../../src/shared/pianola/pianola-attention';
import type { PianolaAsk, PianolaBrief } from '../../src/shared/pianola/pianola-programs';
import { NO_INSTRUCTIONS } from '../../src/shared/pianola/turn/instructions';
import { THEMES } from '../../src/shared/themes';

const params = new URLSearchParams(location.search);
const state = params.get('state');
const empty = state === 'empty';
const theme = THEMES.dracula;
const colors = theme.colors;
for (const [name, color] of Object.entries({
	'bg-main': colors.bgMain,
	'text-main': colors.textMain,
	border: colors.border,
	'accent-color': colors.accent,
	'accent-fg': colors.accentForeground,
	success: colors.success,
	warning: colors.warning,
	error: colors.error,
})) {
	document.documentElement.style.setProperty(`--${name}`, color);
}

const ask: PianolaAsk = {
	id: 'review',
	createdAt: new Date().toISOString(),
	updatedAt: new Date().toISOString(),
	programId: 'release',
	title: 'Review the release checklist',
	detail: 'The checklist is ready for approval.',
	severity: 'medium',
	dedupeKey: 'review',
	status: 'open',
};
const memory: MemoryState = {
	config: {
		enabled: true,
		userId: 'operator',
		roots: [],
		exclusions: [],
		mode: 'local',
		endpoint: '',
		model: '',
		hostedConsent: false,
		inputPrice: 0,
		outputPrice: 0,
		tokenBudget: 0,
		dollarBudget: 0,
		ongoing: false,
	},
	progress: {
		running: false,
		paused: false,
		phase: 'idle',
		sources: 72,
		completed: 6,
		failed: 0,
		excluded: 0,
		pending: 66,
		memories: 0,
		inputTokens: 0,
		outputTokens: 0,
		reservedTokens: 0,
		dollars: 0,
		error: null,
		embeddingSpace: '',
	},
};

// Seed the IPC boundary, not the tab markup or layout.
Object.assign(window, {
	maestro: {
		pianola: {
			supervisor: {
				list: async () => ({
					targets: empty
						? []
						: [{ id: 'fleet', kind: 'watch-scope', enabled: false, createdAt: 0 }],
					health: [],
					checkpoints: [],
					canConfigure: true,
					rulesChangedFor: [],
					approvedRules: {},
					judge: { allowed: false, everywhere: false, projects: [] },
					reader: { name: null, setting: { mode: 'strong' } },
				}),
			},
			getDecisions: async () => [],
			getBrief: async (): Promise<PianolaBrief | null> =>
				empty
					? null
					: {
							generatedAt: ask.updatedAt,
							needsMe: [],
							inFlight: [],
							waiting: [],
							verified: [],
							programs: [
								{
									id: 'release',
									title: 'Release checklist',
									status: 'active',
									openAsks: 1,
									running: 0,
									verifiedLast7d: 0,
									loop: { supervised: false },
								},
							],
						},
			getAsks: async () => (empty ? [] : [ask]),
			getPrograms: async () => [],
			getAttention: async () => NO_ATTENTION,
			getInstructions: async () => NO_INSTRUCTIONS,
			getRules: async () => ({ rules: [], malformed: false }),
			getSuggestions: async () => null,
			getDamagedFiles: async () => [],
			memory: async ({ action }: MemoryRequest) => {
				if (action !== 'status') return [];
				if (state === 'loading') return new Promise(() => {});
				if (state === 'error') throw new Error('Saved memory could not be read');
				return memory;
			},
		},
	},
});

useUIStore.setState({ pianolaPage: state === 'default' || empty ? 'now' : 'memory' });
createRoot(document.getElementById('root')!).render(
	<main
		className="mx-auto flex h-full flex-col"
		style={{ width: '100%', maxWidth: params.has('narrow') ? 338 : 900 }}
	>
		<PianolaDashboard theme={theme} onJumpToAgent={() => {}} />
	</main>
);
