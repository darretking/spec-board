# UI restyle — independent review decisions (binding)

Review of `docs/ui-restyle-prompt.md` against web/src and the web tests. Where these decisions
differ from the prompt, these win.

## A. Conflicts with tests/behaviour
1. **Project switcher.** Build the button and menu. Rewrite the assertions in
   test/web-m13.test.tsx:92-104 to open the menu and check the menu items and the button's
   accessible name.
   - Button: `aria-haspopup="menu"`, `aria-expanded`, and `aria-labelledby` pointing at a
     visually hidden "Project" label plus the project name.
   - Rows are `role="menuitem"` / `menuitemradio`. The menu is closed by default.
   - The demo row is `aria-disabled` while `demoBusy`.
2. **Single-role lookups.** Tests do `getByRole('status'|'alert'|'note')` in several places.
   Don't add new elements with these roles, except:
   - the toast stack: one always-mounted `<div aria-live="polite">` with no role; an error toast
     gets `role="alert"` only while it is shown;
   - the connection banner, which renders only after 2s of disconnect.
   The running indicator, footer, skeletons and switcher progress get no role. The existing demo
   progress keeps its `role="status"`. All existing banners and notes keep their role and class
   (`banner`, `base-behind`, `imported-note`, `token-once`).
3. **ConfirmDialog focus.** Initial focus goes on Cancel only when `destructive`; non-destructive
   dialogs keep their current focus (dry-run:64 asserts focus on Merge and that Enter confirms).
   - Keep the `danger destructive` classes.
   - Acknowledgement dialogs (`cancelLabel: null`) show "Close"; keep the 'OK' default for
     backward compatibility.
4. **Card helpers.** Don't change the return shape of `requestCard` / `taskNote` (they are
   compared with `toEqual`). Work out the rail colour in render.
5. **Auto toggle.** Stays a native checkbox labelled "Auto", styled as a switch. `aria-pressed`
   is only for the theme and density buttons.
6. **Busy labels.** Only on the listed actions, with `aria-busy="true"`; "Accepting…" still
   matches `/Accept/`. Icons are always `aria-hidden`.

## B. Mapping to what exists
- **Needs-you:** `snap.needsYou`, the `pill-needs` button, `t.needsYou`/`r.needsYou`, J /
  Shift+J. There is no "unread", so show the needs-you dot only.
- **Card rail:**
  - red: `needsYou==='error'`, "Planning failed" or a "Blocked" note;
  - amber: `kind==='wait'`;
  - green: done (not abandoned);
  - neutral with the running dot: `live`;
  - neutral: anything else.
  Columns themselves stay uncoloured.
- **Running indicator:** there is no start timestamp, so show "Running" plus the status line,
  with no timer. No API change.
- **Usage limit:** no banner. Restyle LimitsCard; "limit reached" becomes a red chip with a
  label.
- **Banners:** one `Banner` component used by repo read-only, BaseBehindBanner (stale base),
  "Branch not in this checkout" and the imported-demo note (role note kept).
- **Reconnect:** add an optional `onDisconnect` third callback to `connectEvents`. `onopen`
  clears the banner and shows "Reconnected" for 2s. FakeEventSource needs no change.
- **Shortcuts:** only J / Shift+J exist; show key hints on the needs-you pill tooltip only.
- **Counts:** Proposals only.
- **Requests view:** remains a placeholder.
- **Toasts:** keep the `toast(text, error)` signature and render a stack: max 3, success
  dismisses after 4s, errors stay. No actions, Undo or server-event toasts. Labels Done / Failed.
- **Below 768px:** no new Back-screen navigation. The dock goes full-screen and keeps its ×
  button with `aria-label="Close panel"`.

## C. Implementation
- **Packages:** add `lucide-preact`, `@fontsource/ibm-plex-sans` and `@fontsource/ibm-plex-mono`
  (5.3.x) as devDependencies, and remove `@fontsource/inter` and `@fontsource/jetbrains-mono`.
- **Fonts:** import only the `latin-400/500/600.css` files of each family. Change every
  font-weight 700 to 600.
- **Icons:** named imports through one `Icon` helper that sets size, `strokeWidth={1.5}`,
  `absoluteStrokeWidth` and `aria-hidden`. Replace the glyphs ✕ ✓ ✗ ● • (use `loader-circle`).
- **Tokens:** a new `web/src/tokens.css`, imported first in main.tsx. Light values on `:root`;
  dark values under both `:root[data-theme="dark"]` and
  `@media (prefers-color-scheme: dark){:root:not([data-theme="light"])}`. Set `color-scheme`.
  - styles.css uses `var()` only. Replace the legacy names (`--sauce`, `--fire`, …) with
    semantic names, and turn the remaining raw rgba/hex values into tokens.
  - Add a vitest that fails on hex or rgb values outside tokens.css.
- **Extra tokens:**
  - diff add/del backgrounds and foreground;
  - primary hover and pressed;
  - amber text: `#7A5A12` light, `#E3C27A` dark;
  - green text: `#2F5A3E` light, primary dark;
  - backdrop, focus ring and meter track.
  - `--text-2` is `#5F685A` (contrast against the selected surface).
- **Theme and density:** client-only. localStorage keys `sb.theme` / `sb.density` in try/catch;
  set the attributes on `<html>` in main.tsx before render.
- **Responsive:** the rail and drawer come from CSS media queries. Keep the DOM and accessible
  names; labels are visually hidden, not removed.
  - `matchMedia('(max-width:1023.98px)')` is used only to set `inert` on the closed drawer
    (happy-dom's 1024px default keeps tests on the expanded layout).
  - The dock overlay breakpoint moves from 1100 to 1279.
  - The board grid keeps its own horizontal scroll.

## D. Scope trims
- Disabled tooltips only where a reason is already known.
- No optimistic UI.
- Skeletons replace only the `Loading…` text and each view's first fetch, after a 300ms delay.
- No column-move animation.
- Footer shows "1 / 3 running"; the read-only tooltip reuses the existing banner wording.
- Nav order: Board, Requests, Proposals, Spec / Usage, Schedules, Changelog / Settings.
- The manual screenshots are a separate follow-up, not part of this change.
