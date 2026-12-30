import type { JSX } from "preact";
import { Panel } from "./Panel";

/** What touch can do on the fractal; the stylesheet shows it on devices with a
 * touchscreen. */
export function GesturesPanel(): JSX.Element {
  return (
    <Panel id="gestures" summary={<span>Gestures</span>}>
      <dl>
        <dt>Pinch</dt>
        <dd>Zoom in or out</dd>
        <dt>Double-tap</dt>
        <dd>Zoom in</dd>
        <dt>Touch and hold</dt>
        <dd>Inspect a point, center it, or center its minibrot</dd>
      </dl>
    </Panel>
  );
}
