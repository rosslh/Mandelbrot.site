import * as L from "leaflet";

const HOLD_MS = 500;
// A finger never rests perfectly still. Beyond this it is a drag.
const MOVE_TOLERANCE_PX = 8;

/** Calls `onLongPress` when a finger is held still on the map. The map's own
 * drag is paused until the finger lifts, so that a small slip doesn't move the
 * view, and the click some browsers send on lifting is dropped. */
export function addLongPressListener(
  map: L.Map,
  onLongPress: (containerPoint: L.Point, latLng: L.LatLng) => void,
) {
  const container = map.getContainer();
  let timer: number | undefined;
  let start: PointerEvent | null = null;
  let held = false;
  let dropClick = false;

  const cancel = () => {
    window.clearTimeout(timer);
    start = null;
  };

  const release = () => {
    cancel();
    if (held) {
      held = false;
      map.dragging.enable();
    }
  };

  // Captured, as the tooltip keeps its own touches from reaching the map.
  window.addEventListener(
    "pointerdown",
    () => {
      dropClick = false;
      cancel();
    },
    true,
  );
  container.addEventListener("pointerdown", (event) => {
    const onControl = (event.target as Element).closest(".leaflet-control");
    // A second finger (not primary) is a pinch.
    if (event.pointerType !== "touch" || !event.isPrimary || onControl) {
      return;
    }
    start = event;
    timer = window.setTimeout(() => {
      start = null;
      held = true;
      dropClick = true;
      map.dragging.disable();
      navigator.vibrate?.(10);
      const point = map.mouseEventToContainerPoint(event);
      onLongPress(point, map.containerPointToLatLng(point));
    }, HOLD_MS);
  });
  window.addEventListener("pointermove", (event) => {
    if (
      start?.pointerId === event.pointerId &&
      Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) >
        MOVE_TOLERANCE_PX
    ) {
      cancel();
    }
  });
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);
  map.on("movestart zoomstart", cancel);

  container.addEventListener(
    "click",
    (event) => {
      if (dropClick) {
        dropClick = false;
        event.stopPropagation();
      }
    },
    true,
  );
  // The browser's own menu for a long press.
  container.addEventListener("contextmenu", (event) => {
    if (start || held) {
      event.preventDefault();
    }
  });
}
