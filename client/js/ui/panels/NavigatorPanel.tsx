import type { JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { useSignal, useSignalEffect } from "@preact/signals";
import { useApp } from "../AppContext";
import NavigatorEngine, {
  NAVIGATOR_CANVAS_LABELS,
  NAVIGATOR_HINTS,
  NAVIGATOR_TOUCH_HINTS,
  ORBIT_HINT,
} from "../NavigatorEngine";
import type { NavigatorMode } from "../../state/uiState";
import { type ChoiceOption, SegmentedChoice } from "../controls";
import { useMediaQuery } from "../hooks";
import { Panel } from "./Panel";

const NAVIGATOR_MODE_OPTIONS: ChoiceOption<NavigatorMode>[] = [
  { value: "minimap", label: "Minimap" },
  { value: "julia", label: "Julia set" },
];

// The details id keeps its historical juliaSet name: the open/closed
// persistence is keyed by it. The elements inside use navigator* ids
// matching the panel's title.
export function NavigatorPanel(): JSX.Element {
  const { map, ui } = useApp();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<NavigatorEngine | null>(null);
  // The Julia parameter readout ("c = …"); reported by the engine, cleared
  // in minimap mode.
  const coordinates = useSignal("");
  const orbitIterations = useSignal("");
  const mode = ui.navigatorMode.value;
  const noHover = useMediaQuery("(hover: none)");
  const hint = (noHover ? NAVIGATOR_TOUCH_HINTS : NAVIGATOR_HINTS)[mode];
  const orbitShown = mode === "julia" && ui.showOrbit.value;

  useEffect(() => {
    const engine = new NavigatorEngine(map, {
      canvas: canvasRef.current!,
      getMode: () => ui.navigatorMode.peek(),
      getShowOrbit: () => ui.showOrbit.peek(),
      // Laid out: the panel is open, and so is the settings sheet that holds
      // it in the compact layout.
      isPanelOpen: () => canvasRef.current!.clientWidth > 0,
      onCoordinates: (text) => {
        coordinates.value = text;
      },
      onOrbitIterations: (text) => {
        orbitIterations.value = text;
      },
    });
    engineRef.current = engine;
    // The map's recolor/re-render appliers notify the panel through this
    // registration, exactly as they notified the old NavigatorPanel class.
    map.navigatorPanel = engine;
    // Rendering only while the panel shows avoids pool traffic for a closed
    // one; this renders as soon as it opens, or changes size.
    const resizeObserver = new ResizeObserver(() => engine.renderCurrentMode());
    resizeObserver.observe(canvasRef.current!);
    return () => {
      resizeObserver.disconnect();
      if (map.navigatorPanel === engine) {
        map.navigatorPanel = null;
      }
      engine.destroy();
      engineRef.current = null;
    };
  }, [map]);

  // A mode switch invalidates the shared canvas and clears the readout.
  useSignalEffect(() => {
    void ui.navigatorMode.value;
    engineRef.current?.handleModeChanged();
  });

  useSignalEffect(() => {
    void ui.showOrbit.value;
    engineRef.current?.paintJulia();
  });

  return (
    <Panel id="juliaSet" summary={<span>Navigator</span>}>
      <SegmentedChoice
        name="navigatorViewMode"
        label="Navigator view"
        options={NAVIGATOR_MODE_OPTIONS}
        value={mode}
        onChange={(value) => {
          ui.navigatorMode.value = value;
        }}
      />
      <p class="secondary" id="navigatorHint">
        {hint}
        {orbitShown && ORBIT_HINT}.
      </p>
      <div id="navigatorThumbnail">
        <canvas
          id="navigatorCanvas"
          ref={canvasRef}
          aria-label={NAVIGATOR_CANVAS_LABELS[mode]}
        ></canvas>
      </div>
      {mode === "julia" && (
        <div id="navigatorReadout">
          <div class="navigator-readout-row">
            <span class="navigator-readout-label">
              {orbitShown && (
                <span class="navigator-point" aria-hidden="true" />
              )}
              c
            </span>
            <span class="navigator-readout-value" id="navigatorCoordinates">
              {coordinates}
            </span>
          </div>
          <div class="navigator-readout-row">
            <div class="checkbox-wrapper">
              <input
                type="checkbox"
                id="showOrbit"
                name="showOrbit"
                checked={orbitShown}
                onChange={(event) => {
                  ui.showOrbit.value = event.currentTarget.checked;
                }}
              />
              <label for="showOrbit">Orbit</label>
            </div>
            {orbitShown && (
              <span
                class="navigator-readout-value"
                id="navigatorOrbitIterations"
              >
                {orbitIterations}
              </span>
            )}
          </div>
        </div>
      )}
    </Panel>
  );
}
