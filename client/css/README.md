# Design system

The interface sits on top of the fractal, so it stays out of the way: dark, neutral surfaces and a single white accent. Color belongs to the fractal. The exceptions are the red histogram handles and the precision-tier diagnostics.

- [`_tokens.scss`](_tokens.scss): the values.
- [`_media.scss`](_media.scss): the media queries for screen size and touch.
- [`_controls.scss`](_controls.scss): buttons, fields and other shared controls.
- [`styles.scss`](styles.scss): the surfaces and the layout of each part of the site.
- [`_blog.scss`](_blog.scss): the articles and the privacy policy, which have their own look.
- [`js/ui/controls.tsx`](../js/ui/controls.tsx): the controls that need more than one element.

## Tokens

Use the role tokens (`--color-*`, `--surface-*`, `--border-*`) rather than the gray ramp they point to.

| Role                                   | Use                                                                 |
| -------------------------------------- | ------------------------------------------------------------------- |
| `--color-text`, `-muted`, `-subtle`    | Headings and values; labels; hints, units and captions              |
| `--color-accent`, `--color-on-accent`  | Primary buttons and selected states, and the text on them           |
| `--surface-panel`                      | Anything docked over the fractal; slightly translucent              |
| `--surface-dialog`                     | Dialogs; solid, so nothing competes with the color preview          |
| `--surface-control`, `--surface-hover` | Fields and wells; hovered rows and quiet buttons                    |
| `--border-surface`, `--border-control` | Panel edges and dividers; field outlines                            |
| `--border-radius`, `-md`, `-lg`        | Controls; grouped controls; whole surfaces                          |
| `--control-height`                     | Height of buttons and fields: 28px, 32px in dialogs, 44px for touch |

## Controls

| Control                         | Use                                                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `<button>`                      | The primary action, at most one per surface                                                                      |
| `.button-secondary`             | An action attached to a field, such as ×2 and ÷2                                                                 |
| `.button-quiet`                 | The way out, such as Cancel                                                                                      |
| `<IconButton>`, or with `large` | Icon-only actions; the `title` is the tooltip and the accessible name                                            |
| `<input>`, `<select>`           | Styled by default, including checkboxes and sliders                                                              |
| `.checkbox-wrapper`             | A checkbox and its label                                                                                         |
| `<SegmentedChoice>`             | Two or three short options; use a `<select>` for more. Add a `description` when an option's effect isn't obvious |
| `<Field>`                       | A labeled row in a dialog                                                                                        |
| `.secondary`                    | Small supporting text                                                                                            |

## Surfaces

- `.overlay`: a panel over the fractal. Docked panels draw only the edges that face the fractal and round only their free corner.
- `.overlay.form-modal`: a dialog. Title, form rows, then `.submit-or-cancel` with the primary action on the right.

## Articles

`.blog-post` pages (articles and the privacy policy, both from `html/blog-template.html`) are for reading, so they leave the dark interface behind: black on white, or the reverse when the system is dark, in a serif face. Color comes from the article's fractal. To add an article, set `order` and `color` in its front matter, where `color` is a deep shade from its image that white text reads on, and add the image to `static` as `<slug>-640.jpg` and `<slug>-1600.jpg`, imported in [`js/static.ts`](../js/static.ts).

## Small screens and touch

Screen size and touch are separate questions: a tablet is large but has no mouse, and a desktop window can be small.

- `$compact` changes the layout. The sidebar becomes a toolbar at the bottom of the screen, and the settings and the site's links open from it as sheets that leave the fractal in view. Phones on their side dock both at the right. `.compact-only` and `.compact-hidden` show and hide parts of the page.
- `$touch` changes sizes. Raise the tokens (`--control-height`, `--icon-button-size`) rather than single controls, and keep targets at 40px or more.
- `$no-hover` is for anything that hovering would reveal. Don't put information only in a `title`; show it as text, with `.touch-only` if only touch needs it.
- Keep fields at 16px or larger on phones; iOS zooms the page into smaller ones.

What the browser can do (share files, go full screen, draw a large canvas) is checked in [`js/device.ts`](../js/device.ts), never guessed from the screen or the browser's name.
