import debounce from "lodash/debounce";
import * as L from "leaflet";
import type MandelbrotMap from "./MandelbrotMap";
import {
  MandelbrotResponse,
  RecolorResponse,
  TileRect,
  TaskThread,
  TileRenderPayload,
} from "./protocol";
import { coloringOptions, supersamplingFactor } from "./config";
import { drawTierOverlay } from "./tierOverlay";
import { isGpuAvailable } from "./state/gpuPreference";

type Done = (error: null, tile: HTMLCanvasElement) => void;

// Idle time between the worker pool coming up (spawned + warmup renders done)
// and the initial tile batch dispatching, so the TurboFan compiles the
// warmups trigger can land before real tiles occupy every core (see
// queueTileGeneration).
const TIER_UP_GRACE_MS = 100;
// Light direct-kernel views skip the grace: power-2 views at direct depth
// whose per-pixel iteration budget (the cap times the supersampling factor
// squared, since a supersampled tile has that many more pixels) is at most
// this. Running their first wave unoptimized (Liftoff) costs less than the
// grace's idle time: even a fully border-bound 200px tile at this budget is
// ~80M iterations, ~17 ms optimized on the direct kernel (0.21 ms/Miter), so
// Liftoff adds well under 100 ms. Heavier views, and every perturbation,
// float-exp or multibrot view (14-100x the direct kernel's cost per
// iteration), keep the grace: their tiles can run for seconds at Liftoff
// (bench/LOG.md 2026-07-10 and 2026-11-09).
const GRACELESS_MAX_ITERATION_BUDGET = 2000;

// Fired (once per page load) when the first map tile finishes rendering.
// index.ts listens for this as proof that the served asset set is healthy and
// its one-shot cache-recovery guards can be re-armed; bootstrap.tsx strips
// share parameters from the address bar on it.
export const firstTileRenderedEvent = "mandelbrot:first-tile-rendered";

let firstTileRendered = false;

function announceFirstTileRendered() {
  if (firstTileRendered) return;
  firstTileRendered = true;
  window.dispatchEvent(new Event(firstTileRenderedEvent));
}

type TileGenerationTask = {
  position: L.Coords;
  canvas: HTMLCanvasElement;
  done: Done;
};

class MandelbrotLayer extends L.GridLayer {
  tileSize: number;
  _map: MandelbrotMap;
  tilesToGenerate: TileGenerationTask[] = [];
  private initialBatchFlushScheduled = false;

  constructor() {
    super({
      noWrap: true,
      tileSize: 200,
    });
  }

  debounceTileGeneration = debounce(this.generateTiles, 350);

  createTile(tilePosition: L.Coords, done: Done) {
    const canvas = L.DomUtil.create(
      "canvas",
      "leaflet-tile",
    ) as HTMLCanvasElement;
    this.shouldImmediatelyGenerateTile()
      ? this.generateTile(canvas, tilePosition, done)
      : this.queueTileGeneration(canvas, tilePosition, done);
    return canvas;
  }

  private shouldImmediatelyGenerateTile(): boolean {
    return (
      this._map.config.maxIterations <= 500 ||
      L.Browser.mobile ||
      L.Browser.android
    );
  }

  private queueTileGeneration(
    canvas: HTMLCanvasElement,
    tilePosition: L.Coords,
    done: Done,
  ) {
    this.tilesToGenerate.push({ position: tilePosition, canvas, done });
    this.debounceTileGeneration();
    // The initial page-load burst is requested in a single tick, but the
    // trailing debounce would leave the worker pool idle for most of its wait
    // (~330 ms of pure latency on every load; workers are spawned and warmed
    // by ~140 ms — bench/LOG.md 2026-07-10). Flush shortly after the pool is
    // fully ready — not immediately: the spawn warmups only *trigger* the
    // wasm tier-up, and dispatching before that TurboFan compile lands makes
    // every worker's first heavy tile run its in-flight kernel call at
    // Liftoff speed while the busy workers starve the compile threads
    // (measured: intermittent +9..+20% on the heaviest direct grid). The
    // grace gives the compile a quiet machine to finish on. Light views skip
    // it (see GRACELESS_MAX_ITERATION_BUDGET). Later batches (pan/zoom
    // flurries, setting changes) keep the debounce.
    if (!this.initialBatchFlushScheduled) {
      this.initialBatchFlushScheduled = true;
      const pixelBudget =
        this._map.config.maxIterations *
        supersamplingFactor(this._map.config) ** 2;
      const graceMs =
        this._map.poolRendersDirectQuadratic &&
        pixelBudget <= GRACELESS_MAX_ITERATION_BUDGET
          ? 0
          : TIER_UP_GRACE_MS;
      void this._map.poolSpawned.then(() => {
        setTimeout(() => this.debounceTileGeneration.flush(), graceMs);
      });
    }
  }

  refresh() {
    let currentMap: MandelbrotMap | null = null;
    if (this._map) {
      currentMap = this._map as MandelbrotMap;
      this.removeFrom(this._map);
    }
    this.addTo(currentMap);
  }

  private getTileRect(tilePosition: L.Coords): TileRect {
    return {
      xMin: tilePosition.x,
      xMax: tilePosition.x + 1,
      yMin: tilePosition.y,
      yMax: tilePosition.y + 1,
      zoom: tilePosition.z,
    };
  }

  // Rounded because the resolved supersampling factor can be fractional (a
  // devicePixelRatio of e.g. 1.25) and the canvas needs integer dimensions.
  private scaledTileSize(): number {
    return Math.round(
      this.getTileSize().x * supersamplingFactor(this._map.config),
    );
  }

  /** The render request for an on-screen tile, with the live settings. */
  buildTilePayload(bounds: TileRect): TileRenderPayload {
    const size = this.scaledTileSize();
    return this._map.regionRenderer.buildPayload(
      bounds,
      size,
      size,
      true,
      undefined,
      undefined,
      // Supersampled tiles draw the distance-estimate boundary at the
      // layout-size tile's weight (issue #54).
      size / this.getTileSize().x,
    );
  }

  /** Renders a tile on the GPU if the settings ask for it and the device has
   * a usable one, or else, and on any GPU failure, with wasm. */
  private async renderTile(
    workerTask: TaskThread,
    payload: TileRenderPayload,
  ): Promise<MandelbrotResponse> {
    const gpu = this._map.gpuRequest(payload);
    if (gpu && (await isGpuAvailable())) {
      try {
        return (await workerTask({
          type: "calculate",
          payload,
          gpu,
        })) as MandelbrotResponse;
      } catch (error) {
        console.warn("GPU tile failed, rendering with wasm:", error);
        if (error instanceof Error && error.name === "GpuStoppedError") {
          this._map.handleGpuStopped();
        }
      }
    }
    return (await workerTask({
      type: "calculate",
      payload,
    })) as MandelbrotResponse;
  }

  private generateTile(
    canvas: HTMLCanvasElement,
    tilePosition: L.Coords,
    done: Done,
  ) {
    const context = canvas.getContext("2d");

    const scaledTileSize = this.scaledTileSize();

    canvas.width = scaledTileSize;
    canvas.height = scaledTileSize;

    const bounds = this.getTileRect(tilePosition);

    const id =
      // Missing on insecure origins, such as a phone testing a dev server.
      typeof crypto?.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`;

    const tileTask = this._map.pool.queue(async (workerTask) => {
      // The render parameters are read here, when a worker picks the task
      // up, so remember which generation they belong to.
      const generation = this._map.renderGeneration;
      const payload = this.buildTilePayload(bounds);
      const response = await this.renderTile(workerTask, payload);

      // A generation bump mid-flight means this tile's escape data describes
      // superseded render parameters: still paint it (its neighbors look the
      // same), but keep it out of the cache. Recorded before the first paint
      // so a recolor pass that starts while this tile is being rewritten
      // below already sees it.
      if (response.values && generation === this._map.renderGeneration) {
        this._map.tileCache.record(
          tilePosition,
          response.minIter,
          response.maxIter,
          canvas,
          response.values,
          response.tier,
        );
      }

      // The returned image was colored with the settings snapshotted at
      // pickup, and color/mapping settings can change while the worker
      // computes — painting that image next to already-recolored neighbors
      // leaves a mixed-palette view. Rewrite the pixels from the escape
      // values with the settings current *now*, repeating if they change
      // again mid-recolor, so the tile always lands painted with the live
      // settings.
      let image: Uint8Array = response.image;
      let paintedColoring = JSON.stringify(payload.coloring);
      while (response.values) {
        const currentColoring = coloringOptions(
          this._map.config,
          this._map.paletteCdf,
        );
        const currentKey = JSON.stringify(currentColoring);
        if (currentKey === paintedColoring) {
          break;
        }
        try {
          image = (await workerTask({
            type: "recolor",
            payload: { values: response.values, coloring: currentColoring },
          })) as RecolorResponse;
        } catch {
          // The pool was terminated by a full re-render, which replaces
          // this tile anyway; paint what we have so the tile still loads.
          break;
        }
        paintedColoring = currentKey;
      }

      const imageData = new ImageData(
        Uint8ClampedArray.from(image),
        scaledTileSize,
        scaledTileSize,
      );
      context.putImageData(imageData, 0, 0);
      canvas.dataset.lane = response.lane;
      // Diagnostics: tint the tile by the precision tier that rendered it
      // (issue #50). Drawn on top of the pixels; a later toggle repaints from
      // the cached escape values, so it never has to be "undrawn".
      if (this._map.config.showTierOverlay) {
        drawTierOverlay(canvas, response.tier);
      }
      announceFirstTileRendered();
      this._map.queuedTileTasks = this._map.queuedTileTasks.filter(
        (task) => task.id !== id,
      );
      done(null, canvas);
    });

    this._map.queuedTileTasks.push({
      id,
      task: tileTask,
      position: tilePosition,
    });

    return canvas;
  }

  private generateTiles() {
    const tilesToGenerate = this.tilesToGenerate.splice(
      0,
      this.tilesToGenerate.length,
    );

    const mapZoom = this._map.getZoom();

    const relevantTasks = tilesToGenerate.filter(
      (task) => task.position.z === mapZoom,
    );

    relevantTasks.forEach((task) => {
      this.generateTile(task.canvas, task.position, task.done);
    });
  }
}

export default MandelbrotLayer;
