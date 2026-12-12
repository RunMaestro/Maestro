/**
 * Deterministic IntersectionObserver fake for jsdom tests.
 * Captures every instance in `FakeIntersectionObserver.instances` so tests can
 * inspect observed elements and trigger intersections synchronously.
 */
export class FakeIntersectionObserver implements IntersectionObserver {
	static instances: FakeIntersectionObserver[] = [];
	callback: IntersectionObserverCallback;
	observed: Element[] = [];
	disconnected = false;
	root = null;
	rootMargin = '';
	thresholds: readonly number[] = [];

	constructor(cb: IntersectionObserverCallback) {
		this.callback = cb;
		FakeIntersectionObserver.instances.push(this);
	}

	observe(el: Element) {
		this.observed.push(el);
	}

	unobserve(el: Element) {
		this.observed = this.observed.filter((o) => o !== el);
	}

	disconnect() {
		this.disconnected = true;
	}

	takeRecords(): IntersectionObserverEntry[] {
		return [];
	}

	/** Synthesize an intersection event for tests. */
	trigger(targets: Element[]) {
		const entries = targets.map(
			(target) =>
				({
					target,
					isIntersecting: true,
					intersectionRatio: 1,
					boundingClientRect: target.getBoundingClientRect(),
					intersectionRect: target.getBoundingClientRect(),
					rootBounds: null,
					time: 0,
				}) as IntersectionObserverEntry
		);
		this.callback(entries, this);
	}
}

/**
 * Install `FakeIntersectionObserver` on `globalThis` and reset tracked instances.
 */
export function installFakeIntersectionObserver(): void {
	(
		globalThis as typeof globalThis & { IntersectionObserver: typeof IntersectionObserver }
	).IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
	FakeIntersectionObserver.instances.length = 0;
}
