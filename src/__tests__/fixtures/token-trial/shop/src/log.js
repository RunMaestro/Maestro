/** One line of what the shop is doing. */
function log(event, detail = '') {
	console.log(`[shop] ${event}${detail === '' ? '' : ` ${detail}`}`);
}

module.exports = { log };
