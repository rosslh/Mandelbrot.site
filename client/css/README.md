# Design system

The interface sits on top of the fractal, so it stays out of the way: dark, neutral surfaces and a single white accent. Color belongs to the fractal. The exceptions are the red histogram handles and the precision-tier diagnostics.

- [`_tokens.scss`](_tokens.scss): the values.
- [`_controls.scss`](_controls.scss): buttons, fields and other shared controls.
- [`styles.scss`](styles.scss): the surfaces and the layout of each part of the site.
- [`js/ui/controls.tsx`](../js/ui/controls.tsx): the controls that need more than one element.

## Tokens

Use the role tokens (`--color-*`, `--surface-*`, `--border-*`) rather than the gray ramp they point to.

| Role                                   | Use                                                           |
| -------------------------------------- | ------------------------------------------------------------- |
| `--color-text`, `-muted`, `-subtle`    | Headings and values; labels; hints, units and captions        |
| `--color-accent`, `--color-on-accent`  | Primary buttons and selected states, and the text on them     |
| `--surface-panel`                      | Anything docked over the fractal; slightly translucent        |
| `--surface-dialog`                     | Dialogs; solid, so nothing competes with the color preview    |
| `--surface-control`, `--surface-hover` | Fields and wells; hovered rows and quiet buttons              |
| `--border-surface`, `--border-control` | Panel edges and dividers; field outlines                      |
| `--border-radius`, `-md`, `-lg`        | Controls; grouped controls; whole surfaces                    |
| `--control-height`                     | Height of buttons and fields: 28px, raised to 32px in dialogs |

## Controls

| Control                                   | Use                                                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `<button>`                                | The primary action, at most one per surface                                                                      |
| `.button-secondary`                       | An action attached to a field, such as ×2 and ÷2                                                                 |
| `.button-quiet`                           | The way out, such as Cancel                                                                                      |
| `.icon-button`, plus `.icon-button-large` | Icon-only actions; always give them a `title`                                                                    |
| `<input>`, `<select>`                     | Styled by default, including checkboxes and sliders                                                              |
| `.checkbox-wrapper`                       | A checkbox and its label                                                                                         |
| `<SegmentedChoice>`                       | Two or three short options; use a `<select>` for more. Add a `description` when an option's effect isn't obvious |
| `<Field>`                                 | A labeled row in a dialog                                                                                        |
| `.secondary`                              | Small supporting text                                                                                            |

## Surfaces

- `.overlay`: a panel over the fractal. Docked panels draw only the edges that face the fractal and round only their free corner.
- `.overlay.form-modal`: a dialog. Title, form rows, then `.submit-or-cancel` with the primary action on the right.
- `.blog-post`: articles and the privacy policy, both from `html/blog-template.html`.
