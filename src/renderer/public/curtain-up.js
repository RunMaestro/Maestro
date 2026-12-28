// Curtain up at launch: the curtains hang closed while the app loads and open
// once the UI is ready.
//
// Runs in <head> before the body parses, so the class it sets is on <html> for
// the very first paint and the curtain (markup and CSS in index.html) is under
// the splash from the start. The splash calls window.__raiseLaunchCurtain()
// when it fades (splash.js), so the curtain opens at the moment the app would
// have appeared anyway: it never holds startup back. It takes no pointer and
// no focus while it opens.
//
// Only the primary desktop window on a cold start: never Quick Chat, the
// cadenza HUD, a floating widget, or a second window (`?windowId=`), and never
// on a renderer reload (sessionStorage survives a reload of the same window).
// The browser build has its own index.html and never loads this file.
//
// The switch is the "Curtain up at launch" setting, mirrored to localStorage by
// the renderer (services/curtains.ts) because settings load long after this.
//
// Keep this file vanilla JS (no module syntax): it is a classic <script> in
// <head>, external because the CSP allows no inline scripts.
(function () {
	var STORAGE_KEY = 'maestro:curtainUpAtLaunch';
	var SHOWN_KEY = 'maestro:curtainUpShown';
	// If the app never says it is ready (a crash, a very slow start), take the
	// curtain away anyway rather than leave it hanging over a working app.
	var HARD_CAP_MS = 20000;
	var OPEN_MS = 1400;
	var FADE_MS = 240;

	var root = document.documentElement;
	var params = new URLSearchParams(window.location.search);
	if (
		params.has('quickChat') ||
		params.has('cadenzaHud') ||
		params.has('floatingWidget') ||
		params.has('windowId') ||
		root.classList.contains('quick-chat-window') ||
		root.classList.contains('cadenza-hud')
	) {
		return;
	}

	try {
		if (window.localStorage.getItem(STORAGE_KEY) === 'false') return;
		if (window.sessionStorage.getItem(SHOWN_KEY)) return;
		window.sessionStorage.setItem(SHOWN_KEY, '1');
	} catch (e) {
		// Storage unavailable: no curtain, never a stuck one.
		return;
	}

	root.classList.add('curtain-up-launch');

	var raised = false;
	function remove() {
		var curtain = document.getElementById('launch-curtain');
		if (curtain && curtain.parentNode) curtain.parentNode.removeChild(curtain);
		root.classList.remove('curtain-up-launch', 'curtain-up-raising');
	}

	window.__raiseLaunchCurtain = function () {
		if (raised) return;
		raised = true;
		clearTimeout(hardCap);
		if (window.performance && performance.mark) performance.mark('maestro:launch-curtain-raise');
		var reduced =
			window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		root.classList.add('curtain-up-raising');
		setTimeout(remove, (reduced ? FADE_MS : OPEN_MS) + 100);
	};

	var hardCap = setTimeout(function () {
		raised = true;
		remove();
	}, HARD_CAP_MS);
})();
