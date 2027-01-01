// Shared controls with structure of their own. Plain buttons, fields and
// checkboxes are styled elements; css/README.md lists the classes.

import type { ComponentChildren, JSX } from "preact";

/** An icon-only button. Its title is both the tooltip and the accessible
 * name. */
export function IconButton({
  title,
  large = false,
  class: className,
  ...props
}: Omit<JSX.IntrinsicElements["button"], "title" | "class"> & {
  title: string;
  large?: boolean;
  class?: string;
}): JSX.Element {
  const classes = ["icon-button", large && "icon-button-large", className];

  return (
    <button
      type="button"
      {...props}
      class={classes.filter(Boolean).join(" ")}
      title={title}
      aria-label={title}
    />
  );
}

/** One labeled row of a dialog's form. The label is plain text that names its
 * controls through `aria-labelledby`, since a row can hold several. */
export function Field({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: ComponentChildren;
}): JSX.Element {
  return (
    <div class="form-field" role="group" aria-labelledby={id}>
      <span class="form-field-label" id={id}>
        {label}
      </span>
      <div class="form-field-control">{children}</div>
    </div>
  );
}

export type ChoiceOption<T extends string> = {
  value: T;
  label: string;
  // What picking this option does, shown while it is selected.
  description?: string;
};

/** A short list of options shown side by side, as radio buttons drawn as one
 * segmented control, so every option is visible and arrow keys move between
 * them. */
export function SegmentedChoice<T extends string>({
  name,
  options,
  value,
  disabled = false,
  label,
  onChange,
}: {
  name: string;
  options: ChoiceOption<T>[];
  value: T;
  disabled?: boolean;
  // Names the group where no Field around it does.
  label?: string;
  onChange: (value: T) => void;
}): JSX.Element {
  const description = options.find(
    (option) => option.value === value,
  )?.description;

  return (
    <>
      <div
        class="segmented-choice"
        role={label ? "radiogroup" : undefined}
        aria-label={label}
      >
        {options.map((option) => (
          <label key={option.value}>
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              disabled={disabled}
              onChange={() => onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
      {description && (
        <p class="form-field-description secondary" aria-live="polite">
          {description}
        </p>
      )}
    </>
  );
}
