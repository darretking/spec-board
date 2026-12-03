# Specboard UI restyle — precise, warm, data-rich

Restyle the existing Specboard web UI (web/src). This is a visual refresh: keep
every screen, feature, route, API call, keyboard shortcut and test-visible
behaviour as it is. Change styling, typography, spacing, icons and interaction
feedback, and consolidate all colours into CSS tokens. Do not add, remove or
rename features. The only new or reworked components allowed are the ones named
below: toasts, banners, skeletons, the project switcher menu, the collapsible
side rail, and the density and theme toggles in Settings.

Target feel: a precise engineering tool for a data-rich project environment.
Warm paper surfaces, dark olive text, soft green actions, thin dividers,
compact controls, monospace for machine values, and clear hierarchy built from
weight and colour rather than size.

## Colour tokens (CSS custom properties on :root)
- Canvas #F8F9F5; side menu #F1F3EC; panels, detail view and dialogs #FDFDFB.
- Selected card/row #E9EDE3; divider #E3E6DC; hover #F2F4ED.
- Primary text #293127; secondary text #687163.
- Primary action #355B43 with white labels; green tint #EAF0E5.
- Amber #FAF3DF for content awaiting your review: proposals, plans awaiting
  confirmation, AI review findings, needs-you items.
- Red #A34535 on #FAECE7 for errors, failed turns, blocked or conflicting
  states, and destructive actions.
- Green means action or completion, amber means awaiting review, red means a
  problem. Always pair colour with a text label or icon. Keep the rest of the
  screen predominantly neutral.
- Flat surfaces and 1px rules. No gradients, dark rails, glass, large shadows
  or colourful badges on every card. Status chips stay quiet except where they
  signal action, review or a problem.

## Themes
- Light tokens on :root. Dark theme under [data-theme="dark"] and under
  prefers-color-scheme: dark (unless the user picked light). Dark: canvas
  #151815, panels #1C201B, side menu #181B17, selected #232823, hover #20251F,
  divider #2B302A, text #E6E9E1 / #9AA294, primary #7FB08C with #10140F
  labels, green tint #1F2A21, amber surfaces #3A3320, red #E08A78 on #3A221D.
- Theme toggle in Settings: System / Light / Dark.

## Typography
- UI: IBM Plex Sans. Data and machine values: IBM Plex Mono. Bundle both
  locally via @fontsource packages: no Google Fonts or other network font
  loading. Fallbacks: system-ui / ui-monospace.
- Monospace for IDs (REQ-001, TASK-003), branch names, commit hashes, file
  paths, model names, diffs, logs and terminal output.
- font-variant-numeric: tabular-nums for all numbers: token counts, usage,
  costs, durations, timers, and counts in column headers, tabs and the side
  menu. Right-align numbers in tables.
- Scale: column/pane headings 13px/20px weight 600, 0.01em tracking; detail
  title 18px/26px weight 600; card titles 13px/19px weight 500; body and
  conversation text 14px/22px; metadata 11.5px/16px in secondary colour;
  section labels 11px uppercase, 0.06em tracking.
- Sentence case everywhere except section labels. One prominent value per
  card or row; everything else muted.

## Spacing and shape
- 4px rhythm: 8px control gaps, 12px card/row padding, 20–28px gutters in the
  detail view, 20–24px between conversation turns.
- Corners: controls 6px; cards, rows and messages 8px; text inputs, popovers
  and dialogs 12px.

## Icons
- Lucide via the lucide-preact package (bundled, imported per icon, no network
  or icon fonts). Outline only; never mix in other icon sets or emoji.
- Size 16px in menus, buttons and cards; 14px inside dense metadata rows;
  20px only in empty states. strokeWidth 1.5 with absoluteStrokeWidth so lines
  stay crisp at every size.
- Colour: currentColor. Secondary text colour by default, primary text on
  hover and active, and the status colour only when the icon carries status
  (always next to a text label).
- Icon-only buttons need an aria-label and a tooltip; decorative icons get
  aria-hidden="true".
- Mapping (use these consistently everywhere; if a name has changed in the
  current Lucide release, use the closest current icon):
  Board square-kanban · Requests inbox · Proposals file-pen-line ·
  Spec book-open · Usage chart-column · Schedules calendar-clock ·
  Changelog history · Settings settings · project switcher chevrons-up-down ·
  current project check · add project folder-plus · demo flask-conical ·
  remove trash-2 · branch git-branch · merge git-merge · PR git-pull-request ·
  changes/diff file-diff · revert undo-2 · terminal/outside session
  square-terminal · conversation message-square · review eye ·
  running loader-circle (spinning; static under reduced motion) ·
  success circle-check · warning triangle-alert · error circle-alert ·
  info info · close x · collapse rail panel-left-close / panel-left-open ·
  external link square-arrow-out-up-right.

## Density and depth
- Two densities via a [data-density] attribute: Comfortable (12px card padding,
  8px gaps) and Compact (8px padding, 4px gaps). Toggle in Settings.
- Board cards: 8px radius, 1px divider border, and a 3px left status rail in
  the stage colour: neutral for idle, green for done/merged, amber for
  awaiting review, red for errors.
- One elevation token, used only for drawers, dialogs, popovers, menus and
  toasts: 0 8px 24px rgba(41,49,39,0.10), 0 1px 2px rgba(41,49,39,0.06).
  Cards stay flat.

## Layout
- Keep the current layout. Align pane and column headers on a shared top edge.
  Each pane or column owns its vertical scroll. No horizontal page scrolling,
  except inside diffs and code blocks.
- Board cards: mono ID, title, one-line status; ellipsis only on long titles
  and previews. Needs-you or unread: small dot plus a heavier title.
- Conversation/transcript: agent and tool output in quiet reading blocks; your
  messages in pale green blocks; system events (status changes, commits,
  reviews) as muted timeline rows. Left-aligned, preserve newlines, wrap long
  strings.
- Field panels (task settings, project settings, usage): two-column
  label/value alignment with numbers right-aligned, subtle horizontal rules,
  no nested card stacks.

## Side menu
Keep every item and what it does; restyle and reorganise only.

- Width 216px, side-menu surface, 1px right divider, own vertical scroll.
  Padding 12px; items 32px tall (36px in Comfortable), 6px radius.
- Logo row at the top, aligned with the shared header top edge: the existing
  mark plus "specboard" in 14px weight 600.

### Project switcher
- Replace the native project select with a button showing the current
  project's name (weight 600) and its base branch in secondary mono, plus a
  chevrons-up-down icon. It opens a popover menu (elevation token, 12px
  radius, 240px wide).
- The menu lists projects first: each row shows the name, a check on the
  current one, and a small "Demo" tag on the demo project. Below a divider
  come the actions: "Add project…", "Try the demo project" (only while no demo
  exists) and "Remove this project…" in red text, last.
- Same functions and handlers as today, with full keyboard support: arrow
  keys, Enter, Escape, type-to-select, and focus returns to the button.
- While the demo installs, show an inline progress row under the switcher: a
  14px spinner plus the current stage ("Cloning…") in secondary text, with
  role="status".

### Navigation
- Group the links under quiet 11px uppercase section labels:
  Work: Board, Requests, Proposals, Spec.
  Activity: Usage, Schedules, Changelog.
  Settings sits alone at the bottom, above the footer.
- Each item: 16px icon plus label. Hover uses the hover surface. The active
  item uses the selected surface, primary text weight 600 and a 2px green bar
  on its left edge, and keeps aria-current="page".
- Counts are right-aligned in tabular mono. The Proposals count uses the amber
  surface (awaiting your review); other counts stay neutral. Hide counts at 0.

### Footer (repo and agent status)
- A compact block at the bottom, separated by a divider:
  - Repo state: a 6px dot plus a label, never the dot alone. "Watching repo"
    is green; "Board read-only" is amber, with a tooltip explaining why.
  - Branch in mono, with a git-branch icon.
  - Agents: "1 / 3 running" in tabular mono with a thin segmented meter (one
    segment per agent slot; filled = running, green).
- The footer updates live from the snapshot with no layout shift.

### Collapsed and small screens
- From 1024 to 1279px the menu collapses to a 56px icon rail: logo mark, a
  project-initial button that opens the same switcher popover, and icons with
  tooltips (label and count). A toggle at the bottom expands it; remember the
  choice in localStorage (wrapped in try/catch).
- Below 1024px it becomes the overlay drawer described under Responsive.

## Interaction states and feedback
Every control gives a visible result within 100ms. Use the tokens; no new
colours.

### Buttons
- Variants: Primary (solid green, white label), Secondary (panel surface, 1px
  border), Quiet (text only, tint on hover), Danger (red text and border;
  solid red only inside a confirm dialog). At most one Primary per view or
  dialog.
- States: hover (one step darker or hover surface); pressed (one step darker
  again plus translateY(1px), 80ms); focus-visible (2px green outline, 2px
  offset); disabled (45% opacity, cursor not-allowed, with a tooltip saying
  why).
- Busy: for actions that take time (merge, push, create PR, accept proposal,
  start task, install demo, remove project) the button keeps its width, shows
  a 14px spinner and a verb in progress ("Merging…"), and stays disabled until
  the server answers. A double click never sends twice.
- Keyboard shortcuts appear as small mono key hints in tooltips and menus.

### Inline feedback
- Prefer feedback where the action happened: the card moves, its status rail
  changes, a muted timeline row is added. Use a toast only for results that
  happen off-screen.
- Optimistic UI only for safe, reversible actions (toggles, renames). Merges,
  pushes, deletes and anything else touching git wait for the server.

### Toasts
- Bottom-right stack, max 3, 360px wide, panel surface, 1px border, elevation
  token, 8px radius, 16px status icon plus a text label (Done / Needs you /
  Failed).
- Success auto-dismisses after 4s and pauses on hover or focus. Errors and
  needs-you stay until dismissed.
- A toast carries at most one action (Open, Undo, View diff, Retry). Offer
  Undo only where the action is really reversible.
- Announce through one polite live region; errors use role="alert".
- Background events from the server stream (task finished, review done, plan
  ready, PR merged) show a toast only for items not currently open. Collapse
  repeats ("3 tasks finished").

### Banners
- Inline at the top of a pane or section, for conditions not tied to one
  click: server disconnected or reconnecting, usage limit reached, branch not
  in this checkout, imported demo notice, stale base.
- Info (neutral), Warning (amber), Error (red), Success (green). Each has an
  icon, a text label, one line of explanation and at most two actions. Never
  colour-only.
- The connection banner appears after 2s of disconnect and clears itself on
  reconnect with a brief "Reconnected" state.

### Confirm dialogs
- Only for destructive or outward actions: delete, remove project, discard,
  revert, merge, push, anything forced. Keep the existing confirm logic,
  including the multi-step project removal confirms; restyle only.
- The title states the action ("Remove Dream App demo?"). The body says what
  will happen and what can't be undone, and lists the affected items. Buttons
  name the action ("Remove project"), never "OK" or "Yes".
- Danger actions use the solid red button. Focus starts on Cancel; Escape
  cancels.

### Loading and empty states
- Skeleton blocks for first loads over 300ms (opacity pulse 0.6–1 over 1.2s,
  static under reduced motion). No full-page spinners.
- A running agent shows a quiet live indicator on its card: a 6px pulsing
  green dot plus "Running · 2m 14s" in tabular mono.
- Every empty state has one sentence of explanation and one action (e.g. empty
  Intake: "No requests yet." plus New request).

### Motion
- 120ms for hover and focus; 160ms ease-out for drawers, dialogs, popovers and
  toasts entering, 120ms exiting; 200ms when a card changes column.
- Under prefers-reduced-motion: no movement, opacity fades only. No motion in
  the transcript.

## Responsive
- At 1280px and wider: the full layout with the expanded side menu.
- 1024–1279px: the side menu collapses to the icon rail; side panels and the
  detail view become overlay drawers.
- Below 1024px: the side menu is an overlay drawer opened from a menu button.
- Drawers have a dimmed backdrop, a close button, Escape, a focus trap and
  focus return. Hidden panes cannot receive keyboard focus.
- Below 768px: board and detail become separate screens with a Back button.
- Compact-screen hit targets at least 40px (preferably 44px). Use 100dvh and
  safe-area padding.

## Accessibility
- Native buttons, selects, textareas, details and dialogs with clear labels.
- Accessible names for icon buttons; aria-pressed for toggles (e.g. Auto,
  density, theme); aria-expanded for pane and rail toggles; visible focus
  outlines.
- Never rely on colour alone for selection, status, review state or errors.
- Text contrast at least 4.5:1 in both themes (3:1 for large text and icons).

## Done when
- All colours come from tokens; no stray hex values in components.
- Fonts and icons are bundled; the app makes no network requests for them.
- Every button has hover, pressed, focus, disabled and busy states.
- Typecheck, the full test suite and the build pass, with no behaviour changes.
  Update tests only where they assert on markup that changed, never on
  behaviour.
- The side menu is checked expanded, as the collapsed rail and as a drawer,
  with the switcher popover open, using the keyboard only.
- Screenshots in light and dark, at 1440px and 390px: board, request detail,
  task detail (Conversation, Review, Changes), Settings, a confirm dialog, a
  success toast, an error toast and a banner. All look consistent.
