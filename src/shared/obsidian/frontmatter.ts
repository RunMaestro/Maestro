/** Where a note's YAML frontmatter ends. Light on purpose: the preview's comment pass needs no YAML parser. */

export interface FrontmatterBlock {
	/** 0-based line of the closing `---`. */
	endLine: number;
	text: string;
}

/** The YAML block between a first-line `---` and the next `---` line, as Obsidian reads it. */
export function findFrontmatter(lines: string[]): FrontmatterBlock | null {
	if (lines.length < 2 || lines[0].trimEnd() !== '---') return null;
	for (let i = 1; i < lines.length; i++) {
		if (lines[i].trimEnd() === '---') return { endLine: i, text: lines.slice(1, i).join('\n') };
	}
	return null;
}
