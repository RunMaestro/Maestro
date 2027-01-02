/**
 * How many single-letter typos turn `a` into `b`: a letter added, left out, or
 * replaced, or two neighbours swapped. For short strings (words, column names).
 */
export function editDistance(a: string, b: string): number {
	const cols = b.length + 1;
	let beforePrevious: number[] = [];
	let previous = Array.from({ length: cols }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j < cols; j++) {
			current[j] = Math.min(
				previous[j] + 1,
				current[j - 1] + 1,
				previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
			);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				current[j] = Math.min(current[j], beforePrevious[j - 2] + 1);
			}
		}
		beforePrevious = previous;
		previous = current;
	}
	return previous[cols - 1];
}
