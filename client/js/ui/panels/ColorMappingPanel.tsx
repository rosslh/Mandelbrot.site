import type { JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { useSignal, useSignalEffect } from "@preact/signals";
import { useApp } from "../AppContext";
import PaletteHistogramRenderer, {
  histogramStats,
  type HistogramView,
} from "../PaletteHistogramRenderer";
import { SettingCheckbox, SettingSelect, SettingSlider } from "../inputs";
import { Panel } from "./Panel";

/** The palette-range histogram (issue #49). The markup lives here; the
 * canvas painting, throttled pixel scans, and pointer-capture marker
 * dragging stay imperative in PaletteHistogramRenderer, which reports what
 * there is to show through `view`. */
function PaletteHistogramPanel(): JSX.Element {
  const { map } = useApp();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const view = useSignal<HistogramView>("loading");
  const rendererRef = useRef<PaletteHistogramRenderer | null>(null);

  useEffect(() => {
    const renderer = new PaletteHistogramRenderer(
      map,
      canvasRef.current!,
      view,
    );
    rendererRef.current = renderer;
    map.paletteHistogram = renderer;
    // Catches up on a size that was 0 while the panel, or in the compact
    // layout the whole settings sheet, was closed.
    const resizeObserver = new ResizeObserver(() => renderer.update());
    resizeObserver.observe(canvasRef.current!);
    return () => {
      resizeObserver.disconnect();
      if (map.paletteHistogram === renderer) {
        map.paletteHistogram = null;
      }
      renderer.destroy();
      rendererRef.current = null;
    };
  }, [map, view]);

  // Repaint when anything the histogram displays changes: its bound markers
  // track the palette window, an iteration-cap change resets the palette
  // ceiling, and a coloring-method change blanks the panel entirely. The
  // renderer's own fingerprints keep redundant repaints cheap.
  useSignalEffect(() => {
    const { signals } = map.store;
    void signals.paletteMinIter.value;
    void signals.paletteMaxIter.value;
    void signals.paletteAutoFit.value;
    void signals.coloringMethod.value;
    void signals.maxIterations.value;
    rendererRef.current?.update();
  });

  // While the view's tiles are still rendering, the last-drawn bars stay up,
  // dimmed beneath a spinner. The stats go at once: stale numbers read as
  // current more easily than stale bars do.
  const loading = view.value === "loading";
  return (
    <div id="paletteHistogram" class={loading ? "loading" : ""}>
      <div id="paletteHistogramCanvasWrap" hidden={view.value === null}>
        <canvas
          id="paletteHistogramCanvas"
          ref={canvasRef}
          aria-label="Histogram of escape times in the current view, with bars tinted by their mapped palette color"
        ></canvas>
        <div class="histogram-spinner" hidden={!loading}></div>
      </div>
      <dl hidden={loading || view.value === null}>
        {histogramStats(view.value).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// The details id keeps its historical paletteRange name: the open/closed
// persistence is keyed by it, and the section's range controls still live
// here.
export function ColorMappingPanel(): JSX.Element {
  const { map } = useApp();
  // The palette range and smoothing only apply to escape-time coloring; the
  // fixed-range methods (distance estimate, atom domains) ignore them, so
  // hide the panel's smooth-coloring checkbox, color-mapping slider and
  // auto-fit checkbox while one is active (the
  // histogram itself blanks out; see PaletteHistogramRenderer). The
  // coloring-method select stays enabled so the user can switch back.
  const mappingHidden = map.store.signals.coloringMethod.value !== "standard";

  return (
    <Panel id="paletteRange" title="Color mapping" reset="resetColorMapping">
      <div class="input-wrapper single-line">
        <label for="coloringMethod">Coloring method</label>
        <SettingSelect setting="coloringMethod" required>
          <option value="standard">Standard</option>
          <option value="distanceEstimate">Distance estimate</option>
          <option value="atomDomain">Atom domains</option>
        </SettingSelect>
      </div>
      <SettingCheckbox
        setting="smoothColoring"
        label="Smooth coloring"
        hidden={mappingHidden}
      />
      <SettingSlider
        label="Histogram coloring"
        hidden={mappingHidden}
        setting="histogramColoring"
        min="0"
        max="100"
        step="1"
        class="full-width"
      />
      <SettingCheckbox
        setting="paletteAutoFit"
        label="Auto-fit range"
        hidden={mappingHidden}
      />
      <PaletteHistogramPanel />
    </Panel>
  );
}
