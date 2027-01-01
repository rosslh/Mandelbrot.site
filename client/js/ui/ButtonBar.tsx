import type { JSX } from "preact";
import { canEncodeVideo } from "../videoEncoding";
import { logEvent } from "../analytics";
import { canShareLinks, copyText, openShareSheet } from "../device";
import type { CompactPanel } from "../state/uiState";
import { useApp } from "./AppContext";
import { IconButton } from "./controls";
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
  const canAnimate = canEncodeVideo();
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
      <IconButton
        id="toggleSettings"
        title="Settings"
        large
        class="compact-only"
        aria-expanded={ui.compactPanel.value === "settings"}
        aria-controls="panels"
        onClick={() => toggleCompactPanel("settings")}
      >
        <SettingsIcon />
      </IconButton>
      {canSaveImage && (
        <IconButton
          id="saveImage"
          title="Save image"
          large
          onClick={(event) => {
            event.stopPropagation();
            ui.saveImageModalOpen.value = !ui.saveImageModalOpen.value;
          }}
        >
          <SaveIcon />
        </IconButton>
      )}
      {canAnimate && (
        <IconButton
          id="animateZoom"
          title="Generate zoom animation"
          large
          onClick={(event) => {
            event.stopPropagation();
            ui.animateModalOpen.value = !ui.animateModalOpen.value;
          }}
        >
          <AnimateIcon />
        </IconButton>
      )}
      <IconButton
        id="shareButton"
        title="Share current view"
        large
        onClick={share}
      >
        <PinIcon />
      </IconButton>
      <IconButton
        id="hideControls"
        title="Hide controls"
        large
        onClick={() => document.body.classList.add("hide-overlays")}
      >
        <HideIcon />
      </IconButton>
      <IconButton
        id="showControls"
        title="Show controls"
        large
        onClick={() => document.body.classList.remove("hide-overlays")}
      >
        <ShowIcon />
      </IconButton>
      {canFullscreen && (
        <IconButton
          id="fullScreen"
          title={isFullscreen ? "Exit full screen" : "Full screen"}
          large
          onClick={toggleFullScreen}
        >
          {isFullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
        </IconButton>
      )}
      <IconButton
        id="toggleAbout"
        title="About this site"
        large
        class="compact-only"
        aria-expanded={ui.compactPanel.value === "about"}
        aria-controls="navigation"
        onClick={() => toggleCompactPanel("about")}
      >
        <InfoIcon />
      </IconButton>
    </div>
  );
}
