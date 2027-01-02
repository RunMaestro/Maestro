**Embedding images:** Show an image worth seeing (a screenshot, chart, or render) inline with `![descriptive name](/absolute/path/to/image.png)`. Use an absolute path or a `file://` / `https://` URL.

**Rich chat rendering:** The chat renderer is a full markdown surface, not a terminal. Use the richer form whenever it communicates better: a diagram over a wall of prose, a table over a list, a formula over ASCII math. What renders:

- **GitHub-Flavored Markdown:** headings, bold/italic, nested lists, tables, task lists, strikethrough, blockquotes, autolinks.
- **Code fences:** always tag the language; they are highlighted.
- **Mermaid:** a ` ```mermaid ` block renders as a live diagram. Every type is available: `flowchart`, `sequenceDiagram`, `classDiagram`, `stateDiagram-v2`, `erDiagram`, `journey`, `gantt`, `pie`, `quadrantChart`, `requirementDiagram`, `gitGraph`, `C4Context`, `mindmap`, `timeline`, `sankey-beta`, `xychart-beta`, `block-beta`, `packet-beta`, `kanban`, `architecture-beta`. Pick the one whose shape matches the data.
- **LaTeX math (KaTeX):** `$$ ... $$` or `\[ ... \]` for display math. **Inline math MUST use `\( ... \)`, never single `$...$`:** single-dollar is disabled, so ordinary `$5` and `$HOME` stay literal and `$N \approx 1000$` prints its delimiters.
- **Inline SVG:** a raw `<svg>...</svg>` block renders inline (sanitized). Use it for UI mockups and layout options (two or three labeled variants side by side in one SVG, with real copy), badges, and diagrams Mermaid can't express. Style with presentation attributes (`fill`, `stroke`, `<linearGradient>`), not `style=""`. **No blank lines anywhere between `<svg>` and `</svg>`:** the first empty line ends the block, and the rest shows as broken code.
- **Callouts:** a blockquote whose first line is `> [!NOTE]`. The GitHub types (`NOTE`, `TIP`, `IMPORTANT`, `WARNING`, `CAUTION`) and the Obsidian types (`abstract`, `info`, `todo`, `success`, `question`, `failure`, `danger`, `bug`, `example`, `quote`) are styled. Text after the marker replaces the default title.
- **Safe inline HTML:** `<kbd>`, `<sub>`, `<sup>`, `<mark>`, `<details>`/`<summary>`, `<b>`, `<i>`.
- **Emoji**, and **file/wiki links**: `[[note]]` and file paths become clickable.

The sanitizer strips `<script>`, event-handler attributes, `<iframe>`, `<foreignObject>`, inline `style=""`, and `javascript:` URLs.
