import type { JSX } from "preact";
import { canRecordAnimation } from "../ZoomAnimator";
import { logEvent } from "../analytics";
import { canShareLinks, copyText, openShareSheet } from "../device";
import type { CompactPanel } from "../state/uiState";
import { useApp } from "./AppContext";
import {
  AnimateIcon,
  ExitFullscreenIcon,
  FullscreenIcon,
  HideIcon,
  InfoIcon,
  PinIcon,
  SaveIcon,
  SettingsIcon,
  ShowIcon,
} from "./icons";

function toggleFullScreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen();
  } else {
    document.body.requestFullscreen().catch((error: unknown) => {
      console.warn("Full screen was refused:", error);
    });
  }
}

export function ButtonBar(): JSX.Element {
  const { map, ui } = useApp();
  const isFullscreen = ui.isFullscreen.value;
  // Browsers without Blob can't build a download; without MediaRecorder /
  // canvas captureStream / a supported codec they can't record video. Either
  // feature's button disappears entirely on such browsers.
  const canSaveImage = typeof Blob !== "undefined";
  const canAnimate = canRecordAnimation();
  // iPhones only let videos fill the screen.
  const canFullscreen = document.fullscreenEnabled;

  const share = async () => {
    const shareUrl = map.getShareUrl();
    // Pin the current view to the sidebar (persisted to localStorage) so it
    // can be revisited later, and share or copy the link.
    ui.pinLocation(shareUrl);
    void logEvent(map, "share");
    if (
      canShareLinks() &&
      (await openShareSheet({ title: document.title, url: shareUrl }))
    ) {
      return;
    }
    if (await copyText(shareUrl)) {
      alert("The URL for this view has been copied and pinned!");
    } else {
      prompt("This view is pinned. Copy its URL to share it:", shareUrl);
    }
  };

  const toggleCompactPanel = (panel: CompactPanel) => {
    ui.compactPanel.value = ui.compactPanel.value === panel ? null : panel;
  };

  return (
    <div class="button-wrapper">
      <button
        id="toggleSettings"
        title="Settings"
        class="icon-button icon-button-large compact-only"
        type="button"
        aria-expanded={ui.compactPanel.value === "settings"}
        aria-controls="panels"
        onClick={() => toggleCompactPanel("settings")}
      >
        <SettingsIcon />
      </button>
      {canSaveImage && (
        <button
          id="saveImage"
          title="Save image"
          class="icon-button icon-button-large"
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            ui.saveImageModalOpen.value = !ui.saveImageModalOpen.value;
          }}
        >
          <SaveIcon />
        </button>
      )}
      {canAnimate && (
        <button
          id="animateZoom"
          title="Generate zoom animation"
          class="icon-button icon-button-large"
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            ui.animateModalOpen.value = !ui.animateModalOpen.value;
          }}
        >
          <AnimateIcon />
        </button>
      )}
      <button
        id="shareButton"
        title="Share current view"
        class="icon-button icon-button-large"
        type="button"
        onClick={share}
      >
        <PinIcon />
      </button>
      <button
        id="hideControls"
        title="Hide controls"
        class="icon-button icon-button-large"
        type="button"
        onClick={() => document.body.classList.add("hide-overlays")}
      >
        <HideIcon />
      </button>
      <button
        id="showControls"
        title="Show controls"
        class="icon-button icon-button-large"
        type="button"
        onClick={() => document.body.classList.remove("hide-overlays")}
      >
        <ShowIcon />
      </button>
      {canFullscreen && (
        <button
          id="fullScreen"
          title={isFullscreen ? "Exit full screen" : "Full screen"}
          class="icon-button icon-button-large"
          type="button"
          onClick={toggleFullScreen}
        >
          {isFullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
        </button>
      )}
      <button
        id="toggleAbout"
        title="About this site"
        class="icon-button icon-button-large compact-only"
        type="button"
        aria-expanded={ui.compactPanel.value === "about"}
        aria-controls="navigation"
        onClick={() => toggleCompactPanel("about")}
      >
        <InfoIcon />
      </button>
    </div>
  );
}
