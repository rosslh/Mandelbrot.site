import * as L from "leaflet";
import clamp from "lodash/clamp";
import throttle from "lodash/throttle";
import { h, render } from "preact";
import type MandelbrotMap from "./MandelbrotMap";
import { copyText, lastInputWasTouch } from "./device";
import { addLongPressListener } from "./longPress";
import { LOG10_2, scientificParts } from "./magnification";
import { latestOnly } from "./latestOnly";
import { maths } from "./maths";
import { CopyIcon } from "./ui/icons";

const SUPERSCRIPT_DIGITS = "⁰¹²³⁴⁵⁶⁷⁸⁹";

// Deep-zoom coordinates run to hundreds of digits, so displayed values are
// trimmed to the decimals the cursor can distinguish (display_decimal_places)
// and then, when still long, shown head…tail. The head keeps the sign and
// magnitude; the tail keeps the digits that change as the cursor moves.
// The full-precision center coordinate remains in the Location panel.
const HEAD_CHARS = 8;
const TAIL_CHARS = 15;

// Gap between the cursor and the tooltip's nearest edge.
const CURSOR_GAP_PX = 12;

// Gap between the tooltip and a panel it would otherwise run beneath.
const EDGE_GAP_PX = 8;

// Minimum spacing between escape-time queries while the cursor moves. Each
// query is a one-pixel render, so this mostly bounds worker-pool traffic
// while tiles are rendering.
const QUERY_THROTTLE_MS = 150;

function formatCoordinate(value: string, displayDigits: number): string {
  const dot = value.indexOf(".");
  const trimmed = dot === -1 ? value : value.slice(0, dot + 1 + displayDigits);
  return trimmed.length > HEAD_CHARS + TAIL_CHARS + 1
    ? trimmed.slice(0, HEAD_CHARS) + "…" + trimmed.slice(-TAIL_CHARS)
    : trimmed;
}

function formatIterations(count: number): string {
  return `${count.toLocaleString()} iteration${count === 1 ? "" : "s"}`;
}

/** Formats 10^`log10` in scientific notation, e.g. "3.2×10⁻⁴⁵". */
function formatScientific(log10: number): string {
  const { mantissa, exponent } = scientificParts(log10, 2);
  const superscript = String(exponent)
    .replace("-", "⁻")
    .replace(/\d/g, (digit) => SUPERSCRIPT_DIGITS[Number(digit)]);
  return `${mantissa}×10${superscript}`;
}

/** Formats `value × 2^-zoomOffset` with its sign. The deep-zoom scale is
 * applied in log space, so tiny values that would underflow f64 (zoomOffset
 * of hundreds) still render exactly. */
function formatScaledOffset(value: number, zoomOffset: number): string {
  const sign = value < 0 ? "−" : "+";
  return value === 0
    ? `${sign}0`
    : sign +
        formatScientific(Math.log10(Math.abs(value)) - zoomOffset * LOG10_2);
}

function createDiv(className = ""): HTMLDivElement {
  const div = document.createElement("div");
  div.className = className;
  return div;
}

/** A cursor-following readout shown while ctrl is held over the fractal:
 * the complex-plane coordinates under the cursor, and the point's escape
 * time computed as a one-pixel render on the worker pool. Covers the hover
 * inspection asks of issues #11 (coordinates) and #38 (escape time).
 *
 * Clicking while inspecting pins the tooltip in place (issue #40): the pinned
 * copy stops following the cursor, swaps in the full-precision coordinates
 * (the hovering readout trims sub-pixel guard digits for legibility), and
 * exposes a copy button. Escape or a click elsewhere dismisses it.
 *
 * On a touchscreen, touch and hold goes straight to the pinned tooltip, which
 * then also offers what the alt-click shortcuts do. */
class PointTooltip {
  private map: MandelbrotMap;
  // Spans the part of the map clear of notches and the screen's edges; the
  // tooltip is placed within it.
  private bounds = createDiv("point-tooltip-bounds");
  // The inspected point, kept so that the tooltip can be placed again when
  // its content changes size.
  private anchor: L.Point | null = null;
  private element = createDiv("overlay point-tooltip");
  private reElement = createDiv("point-tooltip-coordinate");
  private imElement = createDiv("point-tooltip-coordinate");
  private offsetElement = createDiv("point-tooltip-offset");
  private escapeTimeElement = createDiv();
  private distanceElement = createDiv();
  private periodElement = createDiv();
  private copyButton = document.createElement("button");
  private touchActions = createDiv("point-tooltip-actions");
  // The most recent mouse position over the map, so pressing ctrl shows the
  // tooltip without waiting for the next mousemove. Null while the cursor
  // is off the map.
  private lastMouse: { containerPoint: L.Point; latLng: L.LatLng } | null =
    null;
  // Increments per escape-time query so stale in-flight results are dropped.
  private queryId = 0;
  // Set once the tooltip is pinned: it stays put and stops tracking the
  // cursor until dismissed. Holds the full-precision coordinates that the
  // copy button writes to the clipboard.
  private pinned: { re: string; im: string; latLng: L.LatLng } | null = null;

  constructor(map: MandelbrotMap) {
    this.map = map;

    this.element.hidden = true;
    this.copyButton.type = "button";
    this.copyButton.className = "icon-button point-tooltip-copy";
    this.showCopied(false);
    this.copyButton.hidden = true;
    this.copyButton.onclick = (event) => {
      // Keep this click from reaching the map's click handler, which would
      // otherwise unpin the tooltip we're copying from.
      event.stopPropagation();
      void this.copyPinnedCoordinates();
    };
    this.touchActions.hidden = true;
    this.touchActions.append(
      this.createTouchAction("Center point", (latLng) =>
        map.setView(latLng, map.getZoom()),
      ),
      this.createTouchAction("Center minibrot", (latLng) =>
        map.centerOnMinibrot(latLng),
      ),
    );
    // A finger on the tooltip scrolls or taps it; the map beneath shouldn't
    // take it for a drag, a tap or a hold.
    this.element.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "touch") {
        event.stopPropagation();
      }
    });
    this.element.addEventListener("click", (event) => {
      if (lastInputWasTouch()) {
        event.stopPropagation();
      }
    });

    this.element.append(
      this.copyButton,
      this.reElement,
      this.imElement,
      this.offsetElement,
      this.escapeTimeElement,
      this.distanceElement,
      this.periodElement,
      this.touchActions,
    );
    this.bounds.append(this.element);
    map.getContainer().appendChild(this.bounds);

    // Results arrive after the tooltip is placed, and can make it grow.
    new ResizeObserver(() => {
      if (this.anchor && !this.element.hidden) {
        this.positionAt(this.anchor);
      }
    }).observe(this.element);

    addLongPressListener(map, (containerPoint, latLng) => {
      this.unpin();
      this.show(containerPoint, latLng);
      this.touchActions.hidden = false;
      this.pin(containerPoint, latLng);
    });

    map.on("mousemove", (event: L.LeafletMouseEvent) => {
      if (lastInputWasTouch()) {
        return;
      }
      this.lastMouse = {
        containerPoint: event.containerPoint,
        latLng: event.latlng,
      };
      if (this.pinned) {
        return;
      }
      if (event.originalEvent.ctrlKey) {
        this.show(event.containerPoint, event.latlng);
      } else {
        this.hide();
      }
    });
    map.on("mouseout", () => {
      this.lastMouse = null;
      if (!this.pinned) {
        this.hide();
      }
    });
    // Clicking while inspecting (ctrl held, tooltip up) pins the tooltip;
    // clicking anywhere else — an ordinary map interaction — dismisses a
    // pinned one. The map's own click handler only recenters on alt-click,
    // so a ctrl pin-click never collides with it.
    map.on("click", (event: L.LeafletMouseEvent) => {
      if (this.pinned) {
        this.dismiss();
      } else if (event.originalEvent.ctrlKey && !this.element.hidden) {
        this.pin(event.containerPoint, event.latlng);
      }
    });
    // The view geometry under the cursor is about to change; the next
    // mousemove re-shows the tooltip with fresh values. A pan or zoom also
    // strands a pinned tooltip on the wrong point, so drop it.
    map.on("movestart zoomstart resize", () => {
      this.dismiss();
    });

    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.pinned) {
        this.dismiss();
        return;
      }
      if (
        event.key === "Control" &&
        !event.repeat &&
        this.lastMouse &&
        !this.pinned
      ) {
        this.show(this.lastMouse.containerPoint, this.lastMouse.latLng);
      }
    });
    window.addEventListener("keyup", (event) => {
      // Releasing ctrl dismisses the hovering readout but leaves a pinned one
      // up — pinning is exactly what lets its values outlive the modifier.
      if (event.key === "Control" && !this.pinned) {
        this.hide();
      }
    });
    // Ctrl is no longer observable after a focus loss (e.g. cmd/alt-tab); a
    // pinned tooltip is deliberate and survives.
    window.addEventListener("blur", () => {
      if (!this.pinned) {
        this.hide();
      }
    });
  }

  /** Pins the tooltip at the clicked point: it stops following the cursor,
   * swaps the trimmed hover coordinates for the full-precision values, and
   * reveals the copy button. */
  private pin(containerPoint: L.Point, latLng: L.LatLng) {
    const { re, im } = this.map.coordinatesAtLatLng(latLng);
    this.pinned = { re, im, latLng };
    this.reElement.textContent = `Re: ${re}`;
    this.imElement.textContent = `Im: ${im}`;
    this.copyButton.hidden = false;
    this.element.classList.add("pinned");
    // Pinned values are selectable and the copy button clickable, unlike the
    // pointer-transparent hovering readout.
    this.element.style.pointerEvents = "auto";
    this.positionAt(containerPoint);
  }

  private unpin() {
    if (!this.pinned) {
      return;
    }
    this.pinned = null;
    this.copyButton.hidden = true;
    this.showCopied(false);
    this.touchActions.hidden = true;
    this.element.classList.remove("pinned");
    this.element.style.pointerEvents = "";
  }

  private dismiss() {
    this.unpin();
    this.hide();
  }

  private createTouchAction(
    label: string,
    act: (latLng: L.LatLng) => void,
  ): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button-secondary";
    button.textContent = label;
    button.onclick = () => {
      const latLng = this.pinned?.latLng;
      this.dismiss();
      if (latLng) {
        act(latLng);
      }
    };
    return button;
  }

  private showCopied(copied: boolean) {
    const title = copied ? "Copied" : "Copy coordinates";
    this.copyButton.title = title;
    this.copyButton.setAttribute("aria-label", title);
    render(copied ? "✓" : h(CopyIcon, null), this.copyButton);
  }

  private async copyPinnedCoordinates() {
    if (!this.pinned) {
      return;
    }
    if (await copyText(`${this.pinned.re}, ${this.pinned.im}`)) {
      this.showCopied(true);
    }
  }

  private show(containerPoint: L.Point, latLng: L.LatLng) {
    const { re, im } = this.map.coordinatesAtLatLng(latLng);
    const displayDigits = maths().display_decimal_places(
      this.map.effectiveZoom,
    );
    this.reElement.textContent = `Re: ${formatCoordinate(re, displayDigits)}`;
    this.imElement.textContent = `Im: ${formatCoordinate(im, displayDigits)}`;
    this.showOffsetFromCenter(latLng, displayDigits);

    // On reveal, blank the escape time until the first result lands; while
    // already visible the previous value stays up (results arrive within a
    // throttle interval, and a steady value beats flicker).
    if (this.element.hidden) {
      this.escapeTimeElement.textContent = "Escape time: …";
      this.distanceElement.textContent = "Distance: …";
      this.distanceElement.hidden = false;
      // Period applies only to in-set points; stay hidden until a result for
      // an in-set point arrives, rather than flash a placeholder that most
      // (exterior) hovers would immediately clear.
      this.periodElement.hidden = true;
      this.element.hidden = false;
    }

    this.positionAt(containerPoint);
    this.throttledQueryPointData(latLng);
  }

  /** The cursor's offset from the view center, in scientific notation. It is
   * a genuinely tiny number where scientific notation is honest and compact,
   * and it changes with every pixel of movement — but only once it drops
   * below what the head…tail absolute display resolves (deep zoom), where it
   * complements the absolute coordinates rather than duplicating them. */
  private showOffsetFromCenter(latLng: L.LatLng, displayDigits: number) {
    const offset = this.map.offsetFromCenterAtLatLng(latLng);

    // The absolute coordinates resolve down to 10^-displayDigits; only show
    // the offset once it is smaller than that (and so no longer visible in
    // the absolute readout). The offset's base-10 exponent is dominated by
    // the shared 2^-zoomOffset scale.
    const largest = Math.max(Math.abs(offset.re), Math.abs(offset.im));
    const exponent =
      largest === 0
        ? -Infinity
        : Math.floor(Math.log10(largest) - offset.zoomOffset * LOG10_2);
    if (exponent >= -displayDigits) {
      this.offsetElement.hidden = true;
      return;
    }

    const re = formatScaledOffset(offset.re, offset.zoomOffset);
    const im = formatScaledOffset(offset.im, offset.zoomOffset);
    this.offsetElement.textContent = `Δ from center: ${re}, ${im}`;
    this.offsetElement.hidden = false;
  }

  private hide() {
    if (this.element.hidden) {
      return;
    }
    this.element.hidden = true;
    this.throttledQueryPointData.cancel();
    this.queryPointData.cancel();
    // Drop any in-flight result so it cannot repaint a future reveal.
    this.queryId += 1;
  }

  /** The area the tooltip can use, in client pixels: its bounds, less the
   * side of each panel away from the point. */
  private availableArea(x: number, y: number) {
    let { left, top, right, bottom } = this.bounds.getBoundingClientRect();

    for (const id of ["inputsWrapper", "navigation"]) {
      const panel = document.getElementById(id)?.getBoundingClientRect();
      // A hidden panel has no size.
      if (!panel?.width) {
        continue;
      }
      // The compact toolbar spans the screen's width, so the point is above
      // it. The other panels are docked in a corner, with room beside them.
      if (x < panel.left) {
        right = Math.min(right, panel.left - EDGE_GAP_PX);
      } else if (x > panel.right) {
        left = Math.max(left, panel.right + EDGE_GAP_PX);
      } else if (y < panel.top) {
        bottom = Math.min(bottom, panel.top - EDGE_GAP_PX);
      } else if (y > panel.bottom) {
        top = Math.max(top, panel.bottom + EDGE_GAP_PX);
      }
    }

    return { left, top, right, bottom };
  }

  /** Places the tooltip above the cursor, or below it where there is no room
   * above, and keeps it within the available area. */
  private positionAt(containerPoint: L.Point) {
    this.anchor = containerPoint;
    const container = this.map.getContainer().getBoundingClientRect();
    const x = container.left + containerPoint.x;
    const y = container.top + containerPoint.y;
    const area = this.availableArea(x, y);

    // Before measuring, as these limits decide the tooltip's size.
    this.element.style.maxHeight = `${area.bottom - area.top}px`;
    this.element.style.setProperty(
      "--available-width",
      `${area.right - area.left}px`,
    );
    const { width, height } = this.element.getBoundingClientRect();

    const above = y - CURSOR_GAP_PX - height;
    const top = above >= area.top ? above : y + CURSOR_GAP_PX;
    const left = x - width / 2;

    const bounds = this.bounds.getBoundingClientRect();
    this.element.style.left = `${clamp(left, area.left, area.right - width) - bounds.left}px`;
    this.element.style.top = `${clamp(top, area.top, area.bottom - height) - bounds.top}px`;
  }

  /** Looks up the values that take a worker. Each is a job of its own, and slow
   * ones must not pile up behind a moving cursor. */
  private queryPointData = latestOnly(async (latLng: L.LatLng) => {
    const id = ++this.queryId;
    const zoom = this.map.getZoom();
    const position = this.map.latLngToTilePosition(latLng, zoom);

    const { regionRenderer } = this.map;
    const showResult = async <T>(
      result: Promise<T>,
      show: (value: T) => void,
    ) => {
      try {
        const value = await result;
        if (id === this.queryId && !this.element.hidden) {
          show(value);
        }
      } catch {
        // The pool was terminated by a re-render; the next hover retries.
      }
    };

    const escapeTime = showResult(
      regionRenderer.escapeIterationsAtPoint(position, zoom),
      (iterations) => {
        this.escapeTimeElement.textContent =
          iterations === null
            ? `In set (>${formatIterations(this.map.config.maxIterations)})`
            : `Escape time: ${formatIterations(iterations)}`;
      },
    );
    // Hidden for in-set points, which have no exterior distance (#42).
    const distance = showResult(
      regionRenderer.distanceToBoundaryAtPoint(position, zoom),
      (value) => {
        this.distanceElement.hidden = value === null;
        this.distanceElement.textContent =
          value === null
            ? ""
            : `Distance: ≈${formatScientific(Math.log10(value))}`;
      },
    );
    // Only in-set points have an attracting cycle (#39), so the row stays
    // hidden for exterior points, and for powers without a period readout.
    const period = showResult(
      regionRenderer.periodAtPoint(position, zoom),
      (value) => {
        this.periodElement.hidden = value === null;
        this.periodElement.textContent =
          value === null ? "" : `Period: ${value.toLocaleString()}`;
      },
    );
    await Promise.all([escapeTime, distance, period]);
  });

  private throttledQueryPointData = throttle(
    this.queryPointData,
    QUERY_THROTTLE_MS,
  );
}

export default PointTooltip;
