/**
 * What `import('@sentry/electron/main')` resolves to inside the `maestro-cli`
 * bundle (aliased in `scripts/build-cli.mjs`).
 *
 * The CLI runs under plain Node with `electron-shim.cjs`, where Sentry is never
 * initialized. Without this shim, `src/main/utils/sentry.ts` (pulled in
 * transitively by shared main-process modules) drags `@sentry/electron`,
 * `@sentry/node`, `@sentry/core`, and `@opentelemetry/*` (~925 KB minified)
 * into the CLI chunks as dead code.
 */
/* global module */

const noop = () => {};

const noopScope = {
	setTag: noop,
	setTags: noop,
	setContext: noop,
	setExtra: noop,
	setUser: noop,
	setLevel: noop,
	addBreadcrumb: noop,
};

module.exports = {
	init: noop,
	captureException: () => '',
	captureMessage: () => '',
	addBreadcrumb: noop,
	setTag: noop,
	setTags: noop,
	setContext: noop,
	setUser: noop,
	flush: () => Promise.resolve(false),
	withScope: (callback) => {
		if (typeof callback === 'function') {
			return callback(noopScope);
		}
		return undefined;
	},
};
