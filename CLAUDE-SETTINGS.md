# CLAUDE-SETTINGS.md

Style guide for anything rendered inside the Settings modal (`src/renderer/components/Settings/`).

Read this **before** adding or editing a settings section. Every rule here is derived from an audit of the `.tsx` files under `src/renderer/components/Settings/` (82 non-test files today) and every theme in `src/shared/themes.ts` (20 ids today, 6 of them light; the contrast table below records the audit-time measurement). Where a rule exists because the codebase disagrees with itself, the audit numbers are quoted so you know which side is canonical.

A setting that belongs to one agent (Edit Agent, a composer chip) rather than to the app also needs a Federation decision: see [FEDERATION.md](docs/agent-guides/FEDERATION.md).

Related: [UI-PATTERNS.md](docs/agent-guides/UI-PATTERNS.md) (modals, layer stack, text selection), [WIDGET-LIBRARY.md](docs/agent-guides/WIDGET-LIBRARY.md) (stat cards, charts, inputs), [[CLAUDE-PATTERNS.md]] §3 (settings persistence plumbing).

---

## 1. The one rule that causes the most rework

**Never apply an `opacity-*` utility and `theme.colors.textDim` to the same text.**

This is "double-dimming". Each channel dims independently, so stacking them multiplies. It is the single most common visual defect in this tree and it is invisible on the theme you happen to be developing against.

```tsx
// WRONG - two dimming channels stacked
<div className="text-xs opacity-70" style={{ color: theme.colors.textDim }}>
	Mentioned agents may modify files in their own workspace.
</div>

// RIGHT - one dimming channel
<div className="text-xs opacity-70">
	Mentioned agents may modify files in their own workspace.
</div>
```

### Why this is not a nitpick

Measured contrast against each theme's `bgMain` (WCAG needs 3:1 for secondary text, 4.5:1 for body):

| Dimming approach                                    | Passed 3:1 (audit) | Dracula (default theme) |
| --------------------------------------------------- | ------------------ | ----------------------- |
| `opacity-70` on inherited `textMain` (the standard) | **21 / 21 themes** | 7.34:1                  |
| `textDim`, no opacity utility                       | 21 / 21 themes     | 3.03:1                  |
| `opacity-50` on inherited `textMain` (old default)  | 15 / 21 themes     | 4.52:1                  |
| `opacity-50` **+** `textDim` (double-dim)           | **4 / 21 themes**  | **1.74:1**              |

Double-dimming costs an average of **1.21 contrast points** and fails the 3:1 floor in **17 of 21 themes**. On Dracula the same sentence renders at 1.74:1 instead of 7.34:1 - roughly a **4x** readability loss. That is why one description reads fine and the one directly below it looks broken.

### Why the standard is `opacity-70`, not `opacity-50`

`opacity-50` used to be the convention and it fails 3:1 in 6 themes, **5 of which are light**. This is structural, not a per-theme accident: on a light background an opacity utility blends dark text _toward_ the background, so even a pure-black `textMain` tops out around 3.9:1. You cannot fix it by editing the theme. `opacity-70` clears 3:1 in every theme (worst is `ayu-light` at 3.12:1; `settingsStyleGuide.test.ts` re-measures all of `THEMES` on every run) while still reading as clearly secondary against a 100% title.

### The trap that produces it

Double-dimming is usually inherited, not typed. It happens when:

1. You copy a neighbouring section that already has the bug, or
2. You pass a `textDim`-colored node **into** a component that already applies opacity. `ToggleSettingRow` wraps `description` in `<p className="text-xs opacity-70">`, so `description={<span style={{ color: theme.colors.textDim }}>...` is a cross-file double-dim that no per-element check would catch.

The tree is currently clean (all 31 historical instances fixed) and `settingsStyleGuide.test.ts` fails the build if one comes back. **Do not disable that test to land a change.**

---

## 2. Canonical anatomy of a settings section

Every section is: **icon heading -> card -> rows**. Nothing else.

```tsx
import { AtSign } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from './SectionCard';
import { ToggleSettingRow } from './ToggleSettingRow';

export function MyFeatureSection({ theme, value, setValue }: MyFeatureSectionProps) {
	return (
		<div data-setting-id="general-my-feature">
			<SettingsSectionHeading icon={AtSign}>My Feature</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					title="Do the thing"
					description="What happens when the thing is done."
					checked={value}
					onChange={setValue}
					clickableRow
				/>
			</SectionCard>
		</div>
	);
}
```

The outer `<div>` carries `data-setting-id` and nothing else. Do not put padding, margins, or borders on it: vertical rhythm between sections is owned by the tab root (`space-y-5`), not by sections.

**Viewport-filling plugin tab exception:** `PluginSettingsCard` may put `flex flex-col flex-1 min-h-0 min-w-0` on its `data-setting-id` root. This direct flex child passes the modal's bounded space through `SectionCard` to the isolated guest. Keep padding, borders, and section spacing on the existing primitives; keep guest scrolling inside the frame and the host media action outside it with `shrink-0`. This sizing exception applies only to the dedicated plugin tab; ordinary settings sections retain the bare anchor.

---

## 3. Use the primitives. Do not hand-roll.

All four already exist. Hand-rolling them is the root cause of the drift this guide exists to stop.

| Need                                 | Use                      | Import from                                               |
| ------------------------------------ | ------------------------ | --------------------------------------------------------- |
| Uppercase section heading + icon     | `SettingsSectionHeading` | `src/renderer/components/Settings/SettingsSectionHeading` |
| The bordered card body               | `SectionCard`            | `.../tabs/DisplayTab/components/SectionCard`              |
| A labelled on/off row                | `ToggleSettingRow`       | `.../tabs/DisplayTab/components/ToggleSettingRow`         |
| A 2-4 way choice                     | `ToggleButtonGroup`      | `src/renderer/components/ToggleButtonGroup`               |
| A bare switch (inside a custom row)  | `ToggleSwitch`           | `src/renderer/components/ui/ToggleSwitch`                 |
| A free-text row (title, field, Save) | `FieldSettingRow`        | `src/renderer/components/Settings/primitives`             |

Current adoption:

| Tab                      | Files | `SettingsSectionHeading`                 | `ToggleSettingRow`             | Double-dim defects |
| ------------------------ | ----- | ---------------------------------------- | ------------------------------ | ------------------ |
| **DisplayTab**           | 26    | 21 files; 2 hand-rolled in Accessibility | the norm                       | **0**              |
| GeneralTab               | 23    | every section                            | specs + 3 sections; 1 file raw | **0**              |
| Settings root            | 14    | 0 (2 hand-rolled, see Remaining)         | n/a                            | **0**              |
| EncoreTab (Plugins tab)  | 6     | 0 of 3 settings bodies                   | n/a                            | **0**              |
| Extensions (marketplace) | 8     | 0 (hand-rolled, see Remaining)           | n/a                            | **0**              |

Double-dim is 0 everywhere because `settingsStyleGuide.test.ts` fails the build on it; the other columns are the live grep.

### `SettingsSectionHeading` note

Pass an intro paragraph as `description`, do not write your own `<p>` after the heading:

```tsx
<SettingsSectionHeading icon={ZoomIn} description="Scales every surface above by the same amount.">
	Zoom
</SettingsSectionHeading>
```

It takes a `ReactNode`, so state-dependent copy and inline `<kbd>` still work. The component owns the gap between the two lines: with a description the label drops to `mb-1` and only the paragraph carries the `mb-2` to the card below. That is the same distance the hand-rolled version produced with `mb-2` plus a `-mt-1`, written once instead of set and then subtracted. `settingsStyleGuide.test.ts` fails on any `-mt-*` in the tree.

**A plain section is a spec, not a component.** Toggles, sliders, choices, and actions are written as a `SettingsSectionSpec` and drawn by `DeclarativeSettingsSection` (`Settings/primitives/DeclarativeSettingsSection.tsx`): copy `WINDOW_CHROME_SPEC` in `DisplayTab/sections.tsx`, or the `LogLevel` / `WebInterface` sections in `GeneralTab/sections.tsx`. A section that needs its own component lives in the tab's `components/`; read `ContextWarningsSection.tsx`, or in `EnvironmentTab` `BrowserSection.tsx`, `PowerSection.tsx`, or `UpdatesSection.tsx` (on `SectionCard` + `ToggleSettingRow`).

### `SectionCard` note

`SectionCard` defaults to `className="space-y-3"`, which spaces its children. If you pass a custom `className` you lose that default, so re-add `space-y-3` unless you deliberately want tight packing.

**A card of several settings is `divided`.** With three or more rows, `space-y-3` alone leaves one block of text: where a setting ends and the next begins is a guess. `<SectionCard divided>` draws a hairline between its direct children and spaces them, so each child reads as one setting. Two rules follow from "direct children":

- One setting is ONE child. A row and its own warning, status line, or buttons go inside one wrapper, or a hairline lands between them.
- Do not add your own `border-t pt-3` (or `ToggleSettingRow`'s `borderTop`) inside a divided card: the card already drew that line.

A card that holds one setting, or one list, stays undivided.

### `FieldSettingRow` note

A free-text setting is `FieldSettingRow`, not a bare `FormInput` under a paragraph. The row title is the input's label (so there is no second, uppercase form label), the description sits above the field, and the buttons that act on the value (`actions`: Save, Check) share the field's line. Pass `width="narrow"` for a short value such as a number or an id. It draws `FormInput` at `density="compact"`, the size of the card's selects and `CardButton`s; the default `FormInput` density is for modal forms.

```tsx
<FieldSettingRow
	theme={theme}
	title="Timeout (ms)"
	description="How long one request may take."
	value={draft}
	onChange={setDraft}
	onSubmit={save}
	submitEnabled={changed}
	error={problem}
	width="narrow"
	actions={<CardButton theme={theme} icon={Check} label="Save" onClick={save} primary />}
/>
```

---

## 4. Typography

Only these five roles exist. If you find yourself inventing a sixth, you are probably building something that should be a card of its own.

| Role                  | Classes                                                                 | Color                            |
| --------------------- | ----------------------------------------------------------------------- | -------------------------------- |
| Group heading         | `text-sm font-bold` over a hairline (`GeneralTab` only)                 | `theme.colors.textMain`          |
| Section heading       | via `SettingsSectionHeading` (`text-xs font-bold opacity-70 uppercase`) | inherit (never override)         |
| Setting title         | `text-sm` (what `ToggleSettingRow` renders; no `font-medium`)           | `theme.colors.textMain`          |
| Description / helper  | `text-xs opacity-70`                                                    | **inherit - do not set a color** |
| Micro-note / footnote | `text-[11px] opacity-55`                                                | inherit                          |

**Two dim levels for text: `opacity-70` for descriptions and `opacity-55` for micro-notes.** Do not invent a third. The tree previously carried five (`40`, `50`, `60`, `70`, `80`) across 93 sites, which is why neighbouring descriptions looked like different design languages. `settingsStyleGuide.test.ts` bans only `opacity-60` on text; four off-scale text sites remain as known debt (`opacity-50` in `GeneralTab/components/PowerSection.tsx:90`, `UtilityAgentSection.tsx:83`, `SshRemotesSection.tsx:194`, `IgnorePatternsSection.tsx:133`). Fix them when you touch the file, and do not add a sixth. `disabled:opacity-*` and a conditional opacity on an inactive control are not text dimming and are fine.

Sizes: `text-xs` for descriptions, `text-sm` only inside dense rows, `text-[11px]` for a genuine third-level footnote. Never go below `text-[10px]`.

**Do not set `color` on description text.** Inheriting `textMain` and dimming once is the convention and it is what the shared primitives hard-code. Setting `textDim` on top of that is the bug in §1.

---

## 5. Color

Pull every color from `theme.colors`. Never hard-code a hex for text, borders, or surfaces: there are 20 themes including 6 light ones (`github-light`, `solarized-light`, `one-light`, `gruvbox-light`, `catppuccin-latte`, `ayu-light`), and a literal will be unreadable in most of them.

| Token                     | Use for                                               |
| ------------------------- | ----------------------------------------------------- |
| `theme.colors.textMain`   | Setting titles, active control labels                 |
| `theme.colors.textDim`    | Standalone secondary text **with no opacity utility** |
| `theme.colors.border`     | Card borders, row dividers                            |
| `theme.colors.bgMain`     | Card fill                                             |
| `theme.colors.bgActivity` | Inset/well fill, inactive control fill                |
| `theme.colors.accentDim`  | Active state of a selected control                    |
| `theme.colors.warning`    | Destructive-adjacent cautions                         |
| `theme.colors.error`      | Validation failures                                   |

Hard-coded hex is acceptable only for semantic data viz where the color _is_ the meaning (the yellow/red threshold dots in `ContextWarningsSection`). Everywhere else it is a bug.

### Warnings

A warning is an icon plus text, colored with `theme.colors.warning`, placed **above** the control it qualifies so it is read before the choice is made:

```tsx
<div className="flex items-start gap-1.5 text-xs mb-2" style={{ color: theme.colors.warning }}>
	<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
	<span>A consulted agent can change files on its own.</span>
</div>
```

`flex-shrink-0 mt-0.5` on the icon is required: without it the icon squashes on narrow modals and sits misaligned against the first text line.

---

## 6. Spacing and order

| Level                      | Rule                                           |
| -------------------------- | ---------------------------------------------- |
| Between sections           | `space-y-5` on the tab root (owned by the tab) |
| Between rows in a card     | `space-y-3` (the `SectionCard` default)        |
| Between settings in a card | a hairline, from `<SectionCard divided>`       |
| Heading -> card            | `mb-2` (baked into `SettingsSectionHeading`)   |
| Title -> description       | `mt-0.5`                                       |
| Description -> control     | `mb-2`                                         |

`space-y-5` is the rhythm for **every** tab, including `EncoreTab`, which used to run at `space-y-6`. Sections carry no margins of their own, so the tab root is the only place that gap is decided and one tab at a different value reads as a different density inside the same modal. `settingsStyleGuide.test.ts` asserts it per tab root.

### Vertical order inside a row is fixed

**Title -> description -> warning (if any) -> control.**

Controls go last and full width. Do not put a wide control in a `justify-between` header row beside the title: it renders narrow and right-aligned, which reads as a different design language from every other section. A `ToggleSwitch` is the one exception - it is small and belongs inline on the right, which is exactly what `ToggleSettingRow` does.

`ToggleButtonGroup` buttons are `flex-1`, so they span the container automatically. The component does **not** accept a `className` prop; wrap it in a spacing div if you need margin. It also takes its type size from its parent: inside a card of compact controls, wrap it in `<div className="max-w-sm text-xs">`, or two words become two full-width slabs at body size.

**A card that is a table of same-shaped rows** (a task and its source, a Model Map slot and its model) is the second exception to "controls go last". Each row puts its one short `<select>` on the right in a fixed column (`SOURCE_COLUMN_CLASS` in `LocalModelsTab/CardParts.tsx`), so the pickers line up and the column reads top to bottom. This holds only when every row of the card has the same single control. A row with a text field, or more than one control, goes back to the fixed order.

**Status is a list, not a sentence.** Read-only facts about a setting (connected or not, what was found, what is missing) are `CardFacts` label and value pairs, never a paragraph of `Label: value. Label: value.` Explanation that most readers need once goes in a `Disclosure` (`src/renderer/components/ui/Disclosure.tsx`), closed by default, with the one sentence everybody must read left outside it. `CardFacts` is in `LocalModelsTab/CardParts.tsx`.

---

## 7. Choosing a control

| Situation                      | Control                                                         |
| ------------------------------ | --------------------------------------------------------------- |
| Boolean                        | `ToggleSettingRow` (with `clickableRow`)                        |
| 2-4 mutually exclusive options | `ToggleButtonGroup`                                             |
| 5+ options                     | Native `<select>`, themed                                       |
| Bounded numeric with feel      | `<input type="range">`                                          |
| Precise numeric                | `<input type="number">` in a themed wrapper                     |
| Free text / paths              | `FieldSettingRow` (it draws `FormInput` at its compact density) |

Set `clickableRow` on `ToggleSettingRow` so the whole row is a hit target. It already wires `role="button"`, `tabIndex`, and Enter/Space handling; do not re-implement that.

---

## 8. Copy

- **Titles**: sentence case, no trailing period. "Automatically name tabs based on first message".
- **Descriptions**: complete sentences with a period. Say what happens, not what the control is.
- **Never hard-code modifier keys.** Use `formatMetaKey()` / `formatShortcutKeys()` from `src/renderer/utils/shortcutFormatter` or the copy is wrong on the other platform.
- **No em-dashes or en-dashes** anywhere (repo-wide rule). Spaced hyphen, comma, or two sentences.
- Descriptions that change with state should read as the _current_ state, not the available action.

---

## 9. Registration checklist

A settings control is not done when it renders. All six steps or it will not persist, will not survive restart, or will not be findable:

1. Settings metadata - `SETTINGS_METADATA` in `src/shared/settingsMetadata.ts` is assembled from seven domain files (`settingsMetadataAppearance`, `Editor`, `Core`, `Connectivity`, `Automation`, `Experience`, `Features`). Add the key to the matching domain file with `description`, `type`, `default`, `category`.
2. Store - in `src/renderer/stores/settingsStore.ts` or the domain slice that owns it (`settings*Slice.ts`: annotator, wakatime, file explorer, notifications, left panel display, browser tabs, shortcuts, theme): interface field, initial-state default, setter action (which must call `window.maestro.settings.set`), and the `allSettings[...]` hydration in `loadAllSettings()` or the slice's `hydrate*Settings()`. Skipping hydration is the classic "setting resets on restart" bug.
3. `src/renderer/hooks/settings/useSettings.ts` - add the field and setter to `UseSettingsReturn`. The store is spread at runtime, but the type is curated, so TS fails without this.
4. `src/main/stores/defaults.ts` - **only** if `MaestroSettings` requires the key. Editor/input-behavior settings deliberately do not live here; their default comes from the metadata file.
5. Searchable registry - add a `SearchableSetting` to the per-tab file (`searchableSettingsGeneral.ts`, `searchableSettingsConversations.ts`, `searchableSettingsAutomation.ts`, `searchableSettingsEnvironment.ts`, `searchableSettingsDisplay.ts`, `searchableSettingsMisc.ts`, `searchableSettingsNotifications.ts`, `searchableSettingsEncore.ts`; `searchableSettings.ts` only composes them) whose `id` exactly matches the `data-setting-id` on your section root. Put every user-visible string from the section into `keywords`. The search shows only the matched wrappers of a section, so give each control the registry names its own `data-setting-id` wrapper, and keep text that belongs to a control inside that control's wrapper.
6. Register the section. On the General, Conversations, Automation, Environment, Display, and Encore tabs the tab does not render sections directly: add a self-contained component to that tab's `sections.tsx` (`GENERAL_SECTION_GROUPS`, `CONVERSATIONS_SECTIONS`, `AUTOMATION_SECTIONS`, `ENVIRONMENT_SECTIONS`, `DISPLAY_SECTIONS`, `ENCORE_SECTIONS`; a setting Maestro owns for one installed plugin goes in `PLUGIN_SECTIONS`). It reads settings with `useSettingsValues()` (never `useSettings()`, whose lifecycle effects would re-read the settings file once per section) and owns its own helper hooks. List every `data-setting-id` it renders in `settingIds`. The tab and the Settings search both mount this one component, so a search result expands to the real section.

`searchableSettings.test.ts` enforces DOM parity in both directions: a `data-setting-id` with no registry entry fails, and a registry entry with no `data-setting-id` fails. It also asserts that specific user-typed phrases surface your section, so add your visible strings to that `it.each` table.

`settingsSections.test.ts` fails when a registry entry of one of those tabs belongs to no section, when an id is listed in two sections, or when a `toggle` key is not a boolean with a `set<Key>` setter.

---

## 10. Review checklist

Before you call a settings change done:

- [ ] No element has both an `opacity-*` utility and `theme.colors.textDim`
- [ ] No `textDim`-colored node passed into `ToggleSettingRow`'s `description`
- [ ] Dim levels are only `opacity-70` (description) or `opacity-55` (micro-note)
- [ ] `SettingsSectionHeading` used, with a Lucide icon
- [ ] `SectionCard` used for the body
- [ ] Order is title -> description -> warning -> control
- [ ] Control spans full width (except an inline `ToggleSwitch`)
- [ ] No hard-coded hex, no hard-coded `Cmd`/`Ctrl`
- [ ] `data-setting-id` matches the entry in the per-tab `searchableSettings<Tab>.ts` file
- [ ] Checked against a light theme (`ayu-light` is the tightest at 3.12:1) and `solarized-dark`
- [ ] `settingsStyleGuide.test.ts` passes
- [ ] `npm run lint` and `lint:eslint` clean

---

## 11. Remediation log and remaining debt

### Resolved

| Item                                     | What was done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Double-dim defects**                   | All 31 sites fixed by deleting the redundant `theme.colors.textDim` override. Two decorative icons were deliberately left alone (their opacity is intentional de-emphasis, not text dimming).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Regression guard**                     | `src/__tests__/renderer/components/Settings/settingsStyleGuide.test.ts` parses every JSX tag in the tree and fails on any element combining an unconditional `opacity-*` with `textDim`. It also fails on hand-rolled headings in the migrated tabs (`GeneralTab`, `ThemeTab`, `ShortcutsTab`), on any `-mt-*` clawing back a heading margin, on a tab root whose section rhythm is not `space-y-5`, and bans `opacity-60` on text (the value the tree keeps drifting back to, which invalidates the contrast measurement below). It re-measures every theme so a `themes.ts` edit cannot push dimmed description text back under 3:1. The opacity rule additionally reaches `FontConfigurationPanel.tsx` and `ui/FontSizeStepper.tsx`, which render into the tree from outside it. |
| **`GeneralTab` headings**                | All 18 migrated to `SettingsSectionHeading`. The System Log Level section had no icon and was given `ScrollText`. `GeneralTab` now has zero hand-rolled headings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Heading `description`**                | `SettingsSectionHeading` grew an optional `description` slot and lost its contradictory `block ... flex` className. The four sections that hand-rolled the paragraph (`FontsSection` x2, the Zoom section, `TypographyResetSection`) now pass it through, which removed their `-mt-1` hacks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **`ThemeTab` / `ShortcutsTab` headings** | The three mode headings and the two shortcut-group headings were hand-rolled at full brightness with `textDim` and no icon. All five migrated to `SettingsSectionHeading`, which also brought them onto the `opacity-70` dim channel.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Tab rhythm**                           | `EncoreTab` (`space-y-6`), `ShortcutsTab` (`space-y-4`) and `ThemeTab`'s picker block (`space-y-6`) unified on `space-y-5`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Opacity scale**                        | 84 sites collapsed from five values (`40/50/60/70/80`) toward two: `opacity-70` for descriptions, `opacity-55` for micro-notes. The test bans `opacity-60` only; the five remaining `opacity-50` / `opacity-40` text sites are listed in §4.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Models panes**                         | Every card under Settings > Models with more than one setting is `divided`; free-text settings are `FieldSettingRow` with their Save on the field's line; hand-rolled buttons moved to `CardButton`; status blocks moved to `CardFacts`; the Gateway explainer moved into a `Disclosure`; the Semantic index card took a `SettingsSectionHeading`; description text that used `textDim` moved to the `opacity-70` channel; a multi-file model shows its folder once instead of every file path.                                                                                                                                                                                                                                                                                     |
| **Low-contrast themes**                  | `solarized-light`'s `textMain` raised from `#5f737b` (4.61:1) to Solarized base02 `#073642` (12.05:1). With `opacity-70`, **every theme clears 3:1** (worst: `ayu-light` at 3.12:1), and the test re-measures on every run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Note on the theme fix: the original plan was to brighten all six failing themes, but the measurement showed no theme's `textDim` was ever below 3:1 and five of the six failures were _light_ themes, where an opacity utility blends text toward the background and even pure-black `textMain` caps near 3.9:1. That is a property of the dimming approach, not of the themes, so raising the description opacity was the actual fix. Only `solarized-light` additionally needed a theme edit.

### Remaining

- **`ConversationsTab` has one hand-rolled toggle row** - `InputBehaviorSection.tsx` uses a raw `ToggleSwitch`; the declarative specs and `BrowserSection`, `PowerSection`, `UpdatesSection` are on `SectionCard` + `ToggleSettingRow`. Migrating it normalises padding and border color, but each row's click/keyboard behaviour needs verifying, so it deserves its own PR. Do it opportunistically when you are already in a section, or as one deliberate pass.
- **Hand-rolled `text-xs font-bold uppercase` headings remain** in the Plugins tab settings bodies (`EncoreTab/components/SymphonyRegistrySection.tsx`, `DirectorNotesSection.tsx`, `CueSettingsSection.tsx`), `DisplayTab/components/AccessibilitySection.tsx` (2), `MaestroPromptsTab.tsx`, `EnvironmentTab.tsx`, the Settings-root `SshRemotesSection.tsx:194` and `IgnorePatternsSection.tsx:133` (both also `opacity-50`), and the marketplace panes `Extensions/WebLoginUsers.tsx` (2), `Extensions/AgentDispatchAllowlist.tsx`, `Extensions/ExtensionDetails.tsx` (4). The style-guide test enforces `GeneralTab`, `ThemeTab` and `ShortcutsTab`; add each remaining scope to `MIGRATED_HEADING_SCOPES` as it is migrated.
- **Off-scale text opacity** - the five `opacity-50` / `opacity-40` text sites in §4. The test only bans `opacity-60`, so these do not fail the build.
- **Sections that follow a heading with their own `<p>`** - the `description` slot exists now, but only the four sections that carried a `-mt-1` have been moved onto it. The rest render an identical paragraph a line lower; migrate them opportunistically.

---

## 12. Where the canon lives

If this guide and the code disagree, the code wins **only** for `DisplayTab`, which is the audited reference. Anywhere else, this guide wins and the code is debt.

When you establish a genuinely new pattern, add it here in the same turn. A pattern that is not written down is a pattern the next agent will re-invent slightly differently, which is how the tree reached ten heading variants.
