import { memo, useMemo, useRef } from 'react';
import type { Session } from '../../types';
import { jumpToAgent } from '../../services/agentNavigation';
import { studioRowTone, type StudioStatus, type StudioTone } from '../../utils/studioStatus';
import { ConductorArc, StudioGlyph } from './StudioStatus';

interface StudioPulseProps {
	sessions: readonly Session[];
	statusOf: (session: Session) => StudioStatus | null;
	/** Agent/thread IDs actively watched by Pianola (deduplicated from Studio's waiting/failed counts). */
	pianolaWatchedIds?: ReadonlySet<string>;
	onSelectThread?: (sessionId: string) => void;
}

const PULSE_TONES: readonly { tone: StudioTone; label: string }[] = [
	{ tone: 'waiting', label: 'waiting' },
	{ tone: 'retrying', label: 'retrying' },
	{ tone: 'working', label: 'working' },
	{ tone: 'done', label: 'done' },
	{ tone: 'failed', label: 'failed' },
];

/**
 * Live Orchestra Pulse: sits directly under Search in the Studio rail so you can
 * read the status of every agent in 0.2 seconds and jump straight to who is
 * working, waiting on you, retrying, or finished.
 */
export const StudioPulse = memo(function StudioPulse({
	sessions,
	statusOf,
	pianolaWatchedIds,
	onSelectThread,
}: StudioPulseProps) {
	const cycleIndexRef = useRef<Record<string, number>>({});

	const { buckets, nodeTones, trackedCount } = useMemo(() => {
		const byTone = new Map<StudioTone, Session[]>();
		const tones: StudioTone[] = [];
		let count = 0;
		for (const session of sessions) {
			if (session.isPianola) continue;
			count += 1;
			const tone = studioRowTone(session, statusOf(session));
			const ownedByPianola =
				(tone === 'waiting' || tone === 'failed') &&
				Boolean(pianolaWatchedIds?.has(session.parentSessionId ?? session.id));
			tones.push(ownedByPianola ? 'ready' : tone);
			if (ownedByPianola) continue;
			const list = byTone.get(tone);
			if (list) list.push(session);
			else byTone.set(tone, [session]);
		}
		const activeBuckets = PULSE_TONES.map(({ tone, label }) => ({
			tone,
			label,
			hits: byTone.get(tone) ?? [],
		})).filter(({ hits }) => hits.length > 0);
		return { buckets: activeBuckets, nodeTones: tones, trackedCount: count };
	}, [sessions, statusOf, pianolaWatchedIds]);

	if (trackedCount === 0) return null;

	const jumpToBucket = (tone: StudioTone, hits: readonly Session[]) => {
		if (hits.length === 0) return;
		const nextIdx = (cycleIndexRef.current[tone] ?? 0) % hits.length;
		cycleIndexRef.current[tone] = nextIdx + 1;
		const targetId = hits[nextIdx].id;
		if (onSelectThread) {
			onSelectThread(targetId);
		} else {
			jumpToAgent(targetId);
		}
	};

	return (
		<div data-studio-pulse role="group" aria-label="Live agent status">
			<div data-studio-pulse-head>
				<ConductorArc variant="compact" nodes={nodeTones} />
				<span>
					{buckets.length === 0
						? 'All quiet'
						: `${trackedCount} ${trackedCount === 1 ? 'thread' : 'threads'}`}
				</span>
			</div>
			{buckets.length === 0 ? (
				<span data-studio-pulse-quiet>Ready when you are</span>
			) : (
				<div data-studio-pulse-pills>
					{buckets.map(({ tone, label, hits }) => (
						<button
							key={tone}
							type="button"
							data-tone={tone}
							onClick={() => jumpToBucket(tone, hits)}
							title={`Jump to ${hits[0].name}`}
						>
							<StudioGlyph tone={tone} />
							<span>
								{hits.length} {label}
							</span>
						</button>
					))}
				</div>
			)}
		</div>
	);
});
