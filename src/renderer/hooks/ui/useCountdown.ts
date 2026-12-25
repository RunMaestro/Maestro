/**
 * useCountdown - milliseconds left until an epoch moment, redrawn on a tick.
 *
 * For a surface that says "sends in 3s" or "retrying in 20s" beside a
 * {@link CountdownBar}: the bar animates itself, the seconds beside it need a
 * re-render, and this is the one clock that drives them. Null in, null out, so
 * a surface with nothing pending runs no interval.
 */

import { useEffect, useState } from 'react';

/** A second is the unit a countdown label shows. */
const DEFAULT_TICK_MS = 1000;

export function useCountdown(
	endsAt: number | null | undefined,
	tickMs: number = DEFAULT_TICK_MS
): number | null {
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		if (endsAt == null) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), tickMs);
		return () => clearInterval(timer);
	}, [endsAt, tickMs]);

	return endsAt == null ? null : Math.max(0, endsAt - now);
}
