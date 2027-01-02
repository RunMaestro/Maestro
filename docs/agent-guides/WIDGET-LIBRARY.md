<!-- Created 2026-06-28 with the shared widget library (Director's Notes Rich Mode, Phase 05) -->

# Widget Library

The shared, theme-aware widget library at `src/renderer/components/widgets/`. Reuse these before hand-rolling stat cards, bar charts, donuts, sparklines, activity timelines, or controlled input controls. Duplicated UI is this codebase's stated #1 maintenance burden; this library exists so the next surface composes widgets instead of reinventing them.

---

## Three rules every widget honors

1. **Theme-aware.** Every widget takes a `theme` prop and derives all colors from `theme.colors.*`. No hardcoded hex, no named Tailwind color utilities (e.g. no `accent-indigo-500`). A widget must read acceptably under any theme, light or dark. The one deliberate exception is `CUE_COLOR` (the cross-app "Cue" brand color from the unified-history language), which is prop-overridable.
2. **Presentational-only.** No IPC calls, no store reads, no `useSettings`. Every widget receives the data it renders through props and draws it deterministically. The owning surface fetches/derives the data and holds any state.
3. **Encore-flag-independent.** The library never imports from `UsageDashboard/` and never gates on the `usageDashboard` (or any other) Encore feature. It renders anywhere - Director's Notes, dashboards, the future dynamic interface - regardless of which Encore features are enabled. Shared chart math that used to live in the Usage Dashboard (e.g. tooltip viewport clamping) was extracted into the library precisely to keep this rule (`output/tooltipGeometry.ts`).

Because of these rules, the same widget drops into any surface without dragging along a feature gate or app wiring.

---

## Import from the barrel

Always import from the public barrel (`components/widgets`), never from the `output/` or `input/` subfolders directly:

```tsx
import { StatCardGrid, ActivityTimeline, ChartErrorBoundary, Slider } from '../widgets';
import type { StatCardDatum, BarDatum, TimelineBucket } from '../widgets';
```

The library splits into two families:

- **Output (production-grade):** presentational widgets that render data. These power live surfaces today (Director's Notes Rich Mode).
- **Input (foundation):** the seed of the controlled input-control family for the upcoming dynamic-interface feature. Small but real; grows as that work lands.

---

## Output family

| Widget                 | Use for                                                                    |
| ---------------------- | -------------------------------------------------------------------------- |
| `StatCard`             | One headline metric: large value, label, optional inline sparkline + icon  |
| `StatCardGrid`         | Responsive auto-fit grid of `StatCard`s from a `StatCardDatum[]`           |
| `SectionCard`          | Titled content card (icon + accent + action slot) framing a block          |
| `ActivityTimeline`     | Compact stacked AUTO/USER/CUE bar timeline from `TimelineBucket[]`         |
| `TypeBreakdown`        | Donut breakdown of `DonutSlice[]` with a center total + legend percentages |
| `AgentActivityBars`    | Horizontal bars from `BarDatum[]`: sorted descending, top-N + overflow row |
| `SuccessFailureWidget` | Single success-vs-failure split bar with counts and percentage             |
| `Sparkline`            | Standalone inline SVG trend line (also embedded by `StatCard`)             |
| `MultiLineChart`       | Several rates as lines over one x axis, with gaps and legend toggles       |
| `ChartTooltip`         | Portaled, cursor-anchored, viewport-clamped tooltip for any chart          |
| `ChartErrorBoundary`   | Catches a throwing chart child and shows a themed retry UI                 |

### Output widget props

Every output widget extends `WidgetProps` (`{ theme: Theme }`) unless noted.

**`StatCard`** - props are `WidgetProps & StatCardDatum`:

- `label: string` - short uppercase metric label.
- `value: number` - rendered with `formatNumber` unless `displayValue` is set.
- `displayValue?: string` - pre-formatted value (e.g. a duration); wins over `value`.
- `trend?: number[]` - sequential values (oldest to newest) for an inline `Sparkline`.
- `color?: string` - accent for the icon + sparkline; defaults to the theme accent.
- `icon?: LucideIcon` - optional icon beside the label.
- `caption?: string` - optional secondary caption under the value.

**`StatCardGrid`**:

- `cards: StatCardDatum[]` - each keyed by its `label`.
- `minColumnWidth?: number` - min column width in px before the grid wraps (default 160).

**`SectionCard`**:

- `title: string`, `children: ReactNode` (the card body).
- `icon?: LucideIcon`, `accent?: string` (icon accent; defaults to theme accent).
- `action?: ReactNode` - right-aligned content in the title row (e.g. a count badge).
- `className?: string` - extra classes for the outer card.

**`ActivityTimeline`**:

- `buckets: TimelineBucket[]` - ordered time slices (oldest to newest).
- `colors?: { auto; user; cue }` - segment colors; defaults to the unified-history language.
- `height?: number` (bar area px, default 96), `showLegend?: boolean` (default true).

**`TypeBreakdown`**:

- `slices: DonutSlice[]` - zero-value slices stay in the legend but draw no arc.
- `size?: number` (outer diameter px, default 132), `thickness?: number` (ring px, default 18).

**`AgentActivityBars`**:

- `data: BarDatum[]` - unsorted is fine; sorted descending internally.
- `topN?: number` - max rows before collapsing the remainder into an overflow row (default 8).
- `emptyLabel?: string` - empty-state message.

**`SuccessFailureWidget`**:

- `successCount: number`, `failureCount: number`.
- `colors?: { success; failure }` - defaults to the theme success/error language.
- `emptyLabel?: string` - shown when there are no recorded outcomes.

**`Sparkline`** (standalone; does NOT extend `WidgetProps` - takes an explicit `color`):

- `data: number[]` - sequential values (oldest to newest). Empty or all-zero data renders a flat collapsed baseline rather than crashing.
- `color: string` (required), `width?` (80), `height?` (24), `fillOpacity?` (0.15), `showEndDot?` (true), `strokeWidth?` (1.5).
- `domain?: { min; max }` - plot against a fixed scale instead of the data's own range (several charts sharing one scale). With a domain, all-zero data draws as a flat line on the floor, not the empty baseline.
- `reference?: { value; color; label? }` - a dashed horizontal mark at `value` on the same scale (a peak, a limit).

**`MultiLineChart`** - for comparing a RATE across groups, where stacking would be meaningless because the values do not sum:

- `xLabels: string[]` - one label per x slot; the axis thins them (`maxXLabels`, default 6) but always keeps the first and last.
- `series: LineSeries[]` - `{ key, label, color, values: Array<number | null>, dashed? }`. `null` is a GAP: the line breaks there instead of diving to zero, and a point with no neighbours draws as a dot.
- `ariaLabel: string` (required), `height?` (160), `formatValue?` (axis + tooltip), `showLegend?` (true), `testId?` (legend buttons get `${testId}-legend-${key}`).
- The legend is the hide/show control; a hidden series leaves the y scale, and the last visible series cannot be hidden. The SVG scales via `viewBox` with non-scaling strokes, so it needs no width measurement.

**`ChartTooltip`** (portaled primitive):

- `anchor: { x; y } | null` - viewport coords, typically the cursor; `null` hides it.
- `theme: Theme`, `children: ReactNode`.
- `width?`, `height?` - size hints for viewport clamping.
- `offset?` - px above the cursor; `testId?` - forwarded to the rendered element.

**`ChartErrorBoundary`** (class component):

- `children: ReactNode`, `theme: Theme`.
- `chartName?: string` - used in the error message ("Failed to render {chartName}") and in logger/Sentry context.
- `onRetry?: () => void` - called when the user clicks Retry. The boundary also resets its own error state on retry. Wrap each chart so one throwing widget cannot blank the whole surface.

### Shared output prop types (`widgets/types.ts`)

- `WidgetProps` - `{ theme: Theme }`, the base every widget extends.
- `StatCardDatum` - one headline metric (see `StatCard` props above).
- `BarDatum` - `{ label: string; value: number; color?: string }`.
- `TimelineBucket` - `{ auto: number; user: number; cue: number }`.
- `DonutSlice` - `{ label: string; value: number; color: string }`.

`clampTooltipToViewport` (from `output/tooltipGeometry.ts`) is also exported for callers building bespoke tooltips - it returns viewport-clamped top-left coordinates you can drop straight into `style.left` / `style.top`.

### Color language

Output widgets follow the unified-history color language so charts read consistently across the app:

- AUTO = `theme.colors.warning`
- USER = `theme.colors.accent`
- CUE = `CUE_COLOR` (the cross-app Cue brand color from `shared/cue-pipeline-types`)
- success = `theme.colors.success`, failure = `theme.colors.error`

Every color is prop-overridable (pass a `colors` override) so a colorblind palette can swap them while keeping Cue consistent.

---

## Input family

The foundation for the upcoming dynamic-interface feature, where an agent (or a playbook) can request structured input from the user by composing themed controls.

### The input-family contract

Every input widget extends `InputWidgetProps<T>` (`input/types.ts`) and is a **controlled component**:

```ts
interface InputWidgetProps<T> {
	theme: Theme; // theme-aware via theme.colors.*
	value: T; // current value (controlled)
	onChange: (next: T) => void; // emits the next value on edit
	disabled?: boolean; // non-interactive + visually muted
	label?: string; // accessible label, wired to the control
}
```

The parent owns the state and re-renders with the next value; the control never holds app state. Like the output family, input widgets are theme-aware, presentational-only (no IPC, no store reads), and Encore-flag-independent. Value shapes are kept serializable (ISO date strings, ordered id arrays) so they survive the IPC bridge and future dynamic-interface payloads.

### Starter primitives

| Widget         | Value type             | Props beyond `InputWidgetProps`                       |
| -------------- | ---------------------- | ----------------------------------------------------- |
| `Slider`       | `SliderValue` (number) | `min?` (0), `max?` (100), `step?` (1), `formatValue?` |
| `RankedChoice` | `RankedChoiceValue`    | `items: RankedChoiceItem[]` (the id->label source)    |

Value types (`input/types.ts`):

- `SliderValue` = `number`.
- `DateRangeValue` = `{ start: string \| null; end: string \| null }` (ISO `YYYY-MM-DD`). Shape defined for the date-range control that lands with the dynamic-interface work.
- `RankedChoiceValue` = `{ orderedIds: string[] }` - a compact, serializable ordering. `RankedChoice` is handed the `id->label` mapping separately via `items` and emits only the order.

These shapes are intentionally small; the family grows as the dynamic-interface work lands.

---

## Widget Gallery (dev preview)

There is no npm/CLI command for the gallery - it is reached in-app via the command palette (Quick Actions, Cmd+K):

**`Debug: Widget Gallery`** - opens `WidgetGallery.tsx`, which renders every output widget and the starter input widgets with representative mock data under the active theme.

The gallery is a self-subscribing modal (it subscribes to the `widgetGallery` modal in the modal store and is mounted once globally in `AppStandaloneModals.tsx`). It is a developer/preview surface, NOT a user-facing feature, and it imports only the public `components/widgets` barrel plus app modal infrastructure - never the Usage Dashboard - so it doubles as a living proof that the library is Encore-flag-independent. Use it to eyeball a widget under every theme (including light themes and colorblind palettes) and to exercise the `ChartErrorBoundary` retry UI via the "Simulate error" toggle.

---

## Where it is used

First consumer: **Director's Notes Rich Mode** (`src/renderer/components/DirectorNotes/RichOverview.tsx`), which composes the widgets from deterministic IPC data (`getGraphData` / `getUnifiedHistory`) and wraps each chart in `ChartErrorBoundary`. The widgets themselves stay presentational; RichOverview owns the fetching and shaping.

---

## Adding a new widget

1. Decide output vs input. Add the file under `output/` or `input/`.
2. Extend `WidgetProps` (output) or `InputWidgetProps<T>` (input). Derive every color from `theme.colors.*`. Take all data via props.
3. Keep it presentational and Encore-flag-independent - no IPC, no store reads, no import from `UsageDashboard/`, no feature gate.
4. `memo` the component (every widget here is memoized) and reuse existing primitives (`Sparkline`, `formatNumber`, `ChartTooltip`) rather than re-deriving SVG paths or number formatting.
5. Export it (and any new prop type) from `index.ts`.
6. Add it to `WidgetGallery.tsx` with representative mock data.
7. Add a row to the tables above and to the "Output Widget Library" section in [UI-PATTERNS.md](UI-PATTERNS.md).
8. Keep presentational widget rendering covered via gallery/manual verification; add unit tests under `src/__tests__/renderer/` only for non-trivial data transformation or layout logic. See [TEST-PATTERNS.md](TEST-PATTERNS.md).

---

## Related guides

- [UI-PATTERNS.md](UI-PATTERNS.md) - theme system, modal system, focus patterns, text-selection rules, and the short "Output Widget Library" pointer.
- [TEST-PATTERNS.md](TEST-PATTERNS.md) - shared theme mock (`createMockTheme`) and render helpers used by the widget tests.
- [STATS-ANALYTICS.md](STATS-ANALYTICS.md) - the Usage Dashboard, which has its own (older) chart components; the shared library was factored to be independent of it.

## Commonly-reimplemented functions: UI components, widgets, markdown, and fonts

These lines are part of the canonical utilities index verified by `npm run docs:verify` against `docs/agent-guides/CANONICAL-UTILITIES.md`. Keep each entry to one line of symbols and paths.

#### UI components and widgets

- **The red X that removes a staged attachment (image tile, Design Mode chip):** `<RemoveBadgeButton>` in `src/renderer/components/ui/RemoveBadgeButton.tsx`
- **A spinning loading icon:** `<Spinner>` in `src/renderer/components/ui/Spinner.tsx` (never `animate-spin` on an `<svg>`)
- **An empty state on a work surface (icon, never a painting):** `<EmptyStatePlaceholder>` in `src/renderer/components/ui/EmptyStatePlaceholder.tsx`
- **A pulsing placeholder bar while content loads:** `<SkeletonBox>` in `src/renderer/components/ui/SkeletonBox.tsx`
- **"How this works" text for a surface:** `<HelpHoverIcon>` in `src/renderer/components/ui/HelpHoverIcon.tsx`
- **The computer a terminal's shell is on:** `<TerminalComputerBadge>` in `src/renderer/components/ui/TerminalComputerBadge.tsx`, `terminalTabComputer()` in `src/renderer/utils/terminalTabHelpers.ts`
- **A round count on an icon's corner:** `<CornerCountBadge>` in `src/renderer/components/ui/CornerCountBadge.tsx`
- **A collapsed panel's reopen rail:** `<CollapsedPanelRail>` in `src/renderer/components/ui/CollapsedPanelRail.tsx`
- **A heading over a run of rows:** `<SectionHeader>` in `src/renderer/components/ui/SectionHeader.tsx`
- **Tiny uppercase state chip:** `<MiniBadge>` in `src/renderer/components/ui/MiniBadge.tsx`
- **Maestro's outward links (website, Discord, docs, swag shop, privacy):** `MAESTRO_LINKS`, `DiscordIcon` in `src/renderer/components/ui/MaestroLinks.tsx`
- **Pills between two groups of controls that must drop when space is tight:** `<FittingPillRow>`, `FITTING_PILL_GRID` in `src/renderer/components/ui/FittingPillRow.tsx`
- **The gold ornate frame at any size:** `<GiltFrame>`, `<GiltFrameBorder>` in `src/renderer/components/ui/GiltFrame.tsx`; on a modal, `<Modal frame>`; on a canvas, `paintGiltFrame()`, `giltFrameLayout()` in `src/renderer/utils/giltFrameCanvas.ts`
- **A modal hung in the gilt frame under the velvet bar (a theatre surface):** `<TheatreModal>`, `<TheatreModalBar>` in `src/renderer/components/ui/TheatreModal.tsx`; `theatreModalDefaultSize()` in `src/renderer/components/ui/theatreModalSize.ts`
- **The house's cream admission ticket (stub, rows, a rule at the foot):** `<TheatreTicket>`, `<TheatreTicketRow>`, `<TheatreTicketHeading>`, `<TheatreTicketLine>` in `src/renderer/components/ui/TheatreTicket.tsx`
- **The house's velvet and gilt buttons:** `<TheatreButton tone>` in `src/renderer/components/ui/TheatreButton.tsx`
- **A celebration dressed as an Opening Night playbill:** `playbill` on `<CelebrationOverlay>`, `<PlaybillProgramme>`, `<PlaybillActions>` in `src/renderer/components/ui/CelebrationPlaybill.tsx`
- **The runmaestro.ai bulb marquee (chasing bulbs, crest, sway):** `<MarqueeSign>`, `layoutMarqueeBulbs()` in `src/renderer/components/ui/MarqueeSign.tsx`
- **Theatre colours (velvet, gold, ticket stock):** `THEATRE_COLORS`, `theatreGoldOn(bg)` in `src/renderer/utils/theatrePalette.ts`
- **A conductor level's portrait (painting, or the silhouette fallback):** `<ConductorPortrait>` in `src/renderer/components/ConductorPortrait.tsx`, `getConductorPortraitSrc()` in `src/renderer/utils/conductorPortraits.ts`
- **A status dot that shows live activity (busy, connecting, retrying):** `activeStatusHalo()` in `src/renderer/utils/theme.tsx`
- **A labeled action button in a panel header:** `<HeaderActionButton>` (`iconOnlyOnPhone`) in `src/renderer/components/ui/HeaderActionButton.tsx`
- **Where text sits inside a `<textarea>` / `<input>` (mirror measurement):** `measureFieldRanges()`, `copyMirroredStyles()`, `MIRRORED_STYLE_PROPS` in `src/renderer/utils/textFieldMirror.ts`.
- **Cmd+D / Cmd+Shift+D multi-occurrence editing:** `findOccurrence()`, `planMultiRangeEdit()`, `wordRangeAt()` in `src/renderer/utils/occurrenceSelection.ts`; `installTextFieldMultiSelection()` in `src/renderer/services/textFieldMultiSelection.ts`; `matchesModChord()` in `src/renderer/utils/modChord.ts`
- **The summary strip above a data preview:** `<DataSummaryStrip>`, `<DataSummaryCount>`, `<DataSummaryFacts>` in `src/renderer/components/ui/DataSummaryStrip.tsx`
- **A text box that narrows a list:** `<FilterInput>` in `src/renderer/components/ui/FilterInput.tsx`
- **A themed check box (with a mixed state):** `<Checkbox>` in `src/renderer/components/ui/Checkbox.tsx`
- **Radio or checkbox rows with a description:** `<RadioGroup>`, `<CheckboxGroup>` in `src/renderer/components/ui/RadioGroup.tsx`
- **Segmented toolbar (sort/filter pill bar):** `<SegmentedControl>` in `src/renderer/components/ui/SegmentedControl.tsx`
- **Paginating a list already in memory:** `usePagination()` in `src/renderer/hooks/ui/usePagination.ts`, `<Pager>` in `src/renderer/components/ui/Pager.tsx` (not `useHistoryPagination`)
- **Sortable table header:** `<SortableTh>` in `src/renderer/components/ui/SortableTh.tsx` + `useTableSort()` in `src/renderer/hooks/ui/useTableSort.ts`
- **A list of editable `key = value` pairs:** `<KeyValueRows>` in `src/renderer/components/ui/KeyValueRows.tsx`, with `recordToKeyValueRows()` / `keyValueRowsToRecords()` beside it
- **Switching a `key = value` entry off without deleting it:** `splitParkedEntries()` / `setKeysParked()` / `parkedPairKeys()` in `src/shared/parkedRecords.ts`
- **Record view for one table row:** `<RecordDetailModal>` in `src/renderer/components/ui/RecordDetailModal.tsx`
- **A virtualized grid over rows an engine pages in:** `<DataGrid>`, `dataGridColumnWidth()`, `nextDataGridSort()` in `src/renderer/components/ui/DataGrid.tsx`
- **A dropdown that picks one of many options by typing (filterable select):** `<FilterableSelect>` in `src/renderer/components/ui/FilterableSelect.tsx`
- **A filter-expression box over a data viewer (Parquet, SQLite):** `<FilterExpressionBar>` in `src/renderer/components/ui/FilterExpressionBar.tsx`, `quoteFilterColumnName()` in `src/shared/parquet/filterExpression.ts`
- **Auto Run run and task totals:** `computeAutoRunMetrics()` in `src/shared/autoRunMetrics.ts`
- **A label that must not truncate:** `useOptionalLabelFits(rowRef)`, `useFittingStep(rowRef, { steps })` in `src/renderer/hooks/ui/useOptionalLabelFits.ts`
- **A button label that must never wrap (swap to a short label):** `<FittingLabel>` in `src/renderer/components/ui/FittingLabel.tsx`
- **A line of text that scrolls sideways when it does not fit:** `<ScrollingText>` in `src/renderer/components/ui/ScrollingText.tsx`
- **A Settings section the search can show inline:** `GENERAL_SECTIONS`, `DISPLAY_SECTIONS`, `ENCORE_SECTIONS` in each tab's `sections.tsx`, `findSettingsSection(settingId)` in `src/renderer/components/Settings/settingsSections.ts`
- **Adding a control to the Left Bar header:** fixed icons in `statusIcons`, others in the CENTER band of `SessionList.tsx`
- **Color math and contrast:** `readableTextOn()`, `isReadableOn()`, `contrastRatio()`, `blendColors()`, `transparentize()`, `adjustBrightness()`, `hexToRgb()` in `src/shared/colorContrast.ts`
- **Diagram labels on fills the AUTHOR chose:** `repairDiagramLabelContrast(svg)` in `src/renderer/utils/diagramLabelContrast.ts`, over `cssColorToHex()` in `src/shared/colorContrast.ts`
- **Whether a string is a CSS color (lenient, or safe to write raw into CSS text):** `isValidCssColor()`, `isStrictCssColor()`, `strictCssColors()` in `src/shared/cssColor.ts`
- **Naming the OS file manager in copy:** `getFileManagerName()`, `fileManagerName()`, `getRevealLabel()`, `getOpenInLabel()` in `src/renderer/utils/platformUtils.ts`
- **Rendering raw terminal output (ANSI):** `useAnsiConverter(theme)` in `src/renderer/hooks/ui/useAnsiConverter.ts`, then `getCachedAnsiHtml()` in `src/renderer/utils/textProcessing.ts`
- **Previewing a parquet file:** `<ParquetViewer>` in `src/renderer/components/ParquetViewer/`, over the main-process engine in `src/main/parquet/` and the shared filter language in `src/shared/parquet/`
- **Graphing a set of documents rather than one:** `BuildOptions.scopeFiles` / `scopeDirectory` in `src/renderer/components/DocumentGraph/graphDataBuilder.ts`, opened via `openGraphScope()` in `fileExplorerStore.ts`
- **Sizing a Document Graph node:** `calculateNodeWidth()`, `calculateNodeHeight()` in `src/renderer/components/DocumentGraph/mindMapLayouts.ts` (never the `NODE_WIDTH` constant)
- **Filtering the Git Log:** `gitLogSearchTerms()`, `matchesGitLogTerms()` in `src/renderer/utils/gitLogSearch.ts`; `contractGitGraphNodes()` in `src/renderer/utils/gitGraphLayout.ts`
- **Layout and navigation for the Git Log graph:** `buildGitGraphCore()`, `computeGitGraphGeometry()`, `stepGitGraphVertical()`, `stepGitGraphHorizontal()` and siblings in `src/renderer/utils/gitGraphLayout.ts`

#### Markdown, text, and fonts

- **Render markdown:** `<Markdown preset="chat | document | release-notes">` from `src/renderer/components/Markdown/`; document map `createMarkdownComponents()` in `src/renderer/utils/markdownConfig.ts`
- **Markdown to plain text (list rows, previews):** `stripMarkdown()`, `flattenMarkdownTables()` in `src/shared/markdown.ts`
- **Clickable task checkboxes in rendered markdown:** `toggleTaskCheckboxAtLine()` in `src/renderer/utils/markdownTasks.ts`, `rehypeSourceLine` in `src/renderer/components/Markdown/rehypeSourceLine.ts`, `onTaskToggle` on `createMarkdownComponents()`
- **A pane that reads and edits a markdown document:** the File Preview stack, never a bare `<textarea>`: `<Markdown preset="document">` to read, `<MarkdownEditor>` from `src/renderer/components/FilePreview/markdownEditor` to write (`MemoryViewer` is the reference)
- **Jumping a markdown preview to a heading:** `scrollToHeadingSlug()`, `headingLevelColor()` in `src/renderer/components/FilePreview/shared/headings.ts`
- **Opening a file AT a heading:** `pendingScrollToHeading` on `handleOpenFileTab()`, consumed by `usePendingHeadingScroll()` in `src/renderer/components/FilePreview/usePendingHeadingScroll.ts`.
- **Markdown headings and their slugs outside a rendered document:** `scanMarkdownHeadings()`, `headingSlug()`, `findHeadingLine()` in `src/shared/markdownHeadings.ts`.
- **Which heading the reader is under right now:** `findActiveHeadingSlug()` in `src/renderer/components/FilePreview/shared/headings.ts`
- **Highlight vs selection in a heading list:** `FilePreviewToc` takes `activeIndex` and keeps its own `selectedIndex`; `-1` is a real value on both
- **Reaching the open file preview from a modal:** `requestHeadingPalette()`, `HEADING_PALETTE_EVENT` in `src/renderer/services/headingPalette.ts`
- **Searching settings:** `searchSettings()`, `pluginPanelSettings()` in `src/renderer/components/Settings/searchableSettings.ts`, `wordFormsPattern()` in `src/renderer/utils/wordForms.ts`
- **Highlighting a search hit:** `highlightMatches()`, `searchMatchRanges()` in `src/renderer/utils/highlightMatches.tsx`
- **Highlighting a FUZZY hit:** `renderFuzzyHighlight()`, `fuzzyMatchWithIndices()` in `src/renderer/utils/search.ts`
- **Highlighting a search hit in rendered text (markdown, a transcript):** `collectTextMatchRanges()`, `setNamedHighlight()`, `clearNamedHighlight()`, `supportsNamedHighlights()` in `src/renderer/utils/textHighlight.ts`
- **Rendering a surface containing `<MarkdownEditor>` in a test:** `markdownEditorModuleMock()` in `src/__tests__/helpers/mockMarkdownEditor.tsx` (CM6 cannot lay itself out in jsdom)
- **Line numbers beside a `<textarea>`:** `<TextareaLineNumbers>` + `lineNumberGutterMetrics()` in `src/renderer/components/ui/TextareaLineNumbers.tsx`
- **Font-family fallback chain:** `withMonoFallback()`, `resolveSurfaceFont()`, `MONO_FALLBACK_STACK` in `src/shared/fontStack.ts`
- **Drawing the MAESTRO wordmark (outlines, never a font):** `<Wordmark>` in `src/renderer/components/ui/Wordmark.tsx`, `wordmarkSvg()`, `layoutWordmark()` in `src/shared/wordmark.ts`
- **Fixed-pitch font for shell text:** `resolveFixedPitchFontFamily()`, `resolveTerminalFontFamily()`, `isFixedPitchStack()` in `src/renderer/utils/fixedPitchFont.ts`; `useFixedPitchFont()` in `src/renderer/hooks/ui/useFixedPitchFont.ts`
- **Saving the user's own font setup:** `captureTypographySnapshot()`, `typographySnapshotPatch()`, `typographySnapshotMatches()` in `src/shared/typographySnapshot.ts`; keys from `TYPOGRAPHY_SURFACE_LIST` in `src/shared/typography.ts`
- **Font zoom on a reading pane:** `useFontScale(storageKey)` in `src/renderer/hooks/ui/useFontScale.ts`, `<FontScaleControl>` in `src/renderer/components/ui/FontScaleControl.tsx`, range math in `src/shared/scaleRange.ts`
