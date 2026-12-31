// Turns a zoom animation's finished frames into a video file.
//
// The frames are encoded with WebCodecs, which takes an explicit timestamp for
// each one, so the video plays evenly however busy the browser was while
// encoding. Browsers without a usable WebCodecs encoder fall back to
// recording a canvas with `MediaRecorder`. That works in real time and stamps
// each frame with the moment it was captured, so a stall while recording ends
// up in the video as a stutter.

import type { AnimationSpec } from "./animationFrames";

export type EncodedVideo = { blob: Blob; extension: "mp4" | "webm" };

type EncodeOptions = {
  spec: AnimationSpec;
  /** Resolves to a frame once it is rendered. Called once for each, in order;
   * the encoder closes the bitmap when it is done with it. */
  takeFrame: (index: number) => Promise<ImageBitmap>;
  frameCount: number;
  /** Called with the number of frames encoded so far. */
  onFrame: (encoded: number) => void;
  /** Throws once the run is cancelled; called between frames. */
  throwIfCancelled: () => void;
};

export type VideoEncoding = (options: EncodeOptions) => Promise<EncodedVideo>;

// MP4 plays in the most places; WebM is for browsers that can't encode H.264,
// and for odd frame sizes, which H.264 doesn't support.
const CODEC_CANDIDATES = ["avc", "vp9", "vp8"] as const;

const RECORDER_MIME_CANDIDATES = [
  "video/mp4;codecs=avc1",
  "video/mp4",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];

// High enough that the fractal's fine boundary detail survives compression at
// 1080p-ish resolutions.
const VIDEO_BITS_PER_SECOND = 16_000_000;

/** True when the browser has some way to make a video, though a particular
 * frame size may still be unsupported (see `pickVideoEncoding`). */
export function canEncodeVideo(): boolean {
  return typeof VideoEncoder !== "undefined" || pickRecorderMime() !== null;
}

/** The best way this browser can encode a video of this spec, or null when it
 * has none. */
export async function pickVideoEncoding(
  spec: AnimationSpec,
): Promise<VideoEncoding | null> {
  const mime = pickRecorderMime();
  const record: VideoEncoding | null =
    mime === null ? null : (options) => recordFrames(options, mime);

  if (typeof VideoEncoder === "undefined") {
    return record;
  }
  const { getFirstEncodableVideoCodec } = await import("mediabunny");
  const codec = await getFirstEncodableVideoCodec([...CODEC_CANDIDATES], {
    width: spec.width,
    height: spec.height,
    bitrate: VIDEO_BITS_PER_SECOND,
  });
  return codec === null
    ? record
    : (options) =>
        encodeFrames(options, codec as (typeof CODEC_CANDIDATES)[number]);
}

/** Encodes the frames at exactly `1 / fps` apart, each as soon as it is
 * rendered and the encoder has room for it. */
async function encodeFrames(
  { spec, takeFrame, frameCount, onFrame, throwIfCancelled }: EncodeOptions,
  codec: (typeof CODEC_CANDIDATES)[number],
): Promise<EncodedVideo> {
  const {
    BufferTarget,
    Mp4OutputFormat,
    Output,
    VideoSample,
    VideoSampleSource,
    WebMOutputFormat,
  } = await import("mediabunny");

  const extension = codec === "avc" ? "mp4" : "webm";
  const target = new BufferTarget();
  const output = new Output({
    format:
      extension === "mp4"
        ? new Mp4OutputFormat({ fastStart: "in-memory" })
        : new WebMOutputFormat(),
    target,
  });
  const source = new VideoSampleSource({
    codec,
    bitrate: VIDEO_BITS_PER_SECOND,
  });
  output.addVideoTrack(source, { frameRate: spec.fps });

  try {
    await output.start();
    for (let index = 0; index < frameCount; index++) {
      const frame = await takeFrame(index);
      try {
        throwIfCancelled();
        const sample = new VideoSample(frame, {
          timestamp: index / spec.fps,
          duration: 1 / spec.fps,
        });
        try {
          // Resolves once the encoder has room for another frame.
          await source.add(sample);
        } finally {
          sample.close();
        }
      } finally {
        frame.close();
      }
      onFrame(index + 1);
    }
    await output.finalize();
  } catch (error) {
    if (output.state !== "finalized") {
      await output.cancel();
    }
    throw error;
  }

  if (!target.buffer) {
    throw new Error("Encoding produced no video.");
  }
  return {
    blob: new Blob([target.buffer], { type: `video/${extension}` }),
    extension,
  };
}

/** The best supported recorder MIME string, or null when the browser can't
 * record a canvas. */
function pickRecorderMime(): string | null {
  if (
    typeof MediaRecorder === "undefined" ||
    typeof HTMLCanvasElement === "undefined" ||
    typeof HTMLCanvasElement.prototype.captureStream !== "function"
  ) {
    return null;
  }
  return (
    RECORDER_MIME_CANDIDATES.find((mime) =>
      MediaRecorder.isTypeSupported(mime),
    ) ?? null
  );
}

/** Blits the frames onto a canvas that a `MediaRecorder` is capturing, at the
 * requested rate. Recording is in real time, so it starts only once every
 * frame is rendered. Preferred mode is a manual capture stream
 * (`captureStream(0)`): each frame is captured by an explicit `requestFrame`,
 * so none are dropped or duplicated. Where the manual API lives varies by
 * engine — Chromium puts `requestFrame` on the video track, Firefox on the
 * stream — and engines with neither (older WebKit) fall back to an
 * auto-capturing stream at the target rate, which records whenever the canvas
 * is repainted. Calling `requestFrame` on a static canvas is the only capture
 * in manual mode, so a missed detection here shows up as a frozen
 * single-frame video — which is why the fallback chain is explicit rather
 * than optional-chained. */
async function recordFrames(
  { spec, takeFrame, frameCount, onFrame, throwIfCancelled }: EncodeOptions,
  mime: string,
): Promise<EncodedVideo> {
  const frames: ImageBitmap[] = [];
  try {
    for (let index = 0; index < frameCount; index++) {
      frames.push(await takeFrame(index));
    }
    return await recordCanvas(spec, frames, onFrame, throwIfCancelled, mime);
  } finally {
    for (const frame of frames) {
      frame.close();
    }
  }
}

function recordCanvas(
  spec: AnimationSpec,
  frames: ImageBitmap[],
  onFrame: EncodeOptions["onFrame"],
  throwIfCancelled: EncodeOptions["throwIfCancelled"],
  mime: string,
): Promise<EncodedVideo> {
  const canvas = document.createElement("canvas");
  canvas.width = spec.width;
  canvas.height = spec.height;
  const context = canvas.getContext("2d");
  if (!context) {
    return Promise.reject(new Error("Could not get canvas context."));
  }

  let stream = canvas.captureStream(0) as MediaStream & {
    requestFrame?: () => void;
  };
  let [track] = stream.getVideoTracks() as (MediaStreamTrack & {
    requestFrame?: () => void;
  })[];
  let requestFrame: (() => void) | null = null;
  if (typeof track.requestFrame === "function") {
    requestFrame = () => track.requestFrame();
  } else if (typeof stream.requestFrame === "function") {
    requestFrame = () => stream.requestFrame();
  } else {
    // No manual capture available: replace the never-capturing manual
    // stream with an auto-capturing one before hooking up the recorder.
    track.stop();
    stream = canvas.captureStream(spec.fps);
    [track] = stream.getVideoTracks();
  }

  const recorder = new MediaRecorder(stream, {
    mimeType: mime,
    videoBitsPerSecond: VIDEO_BITS_PER_SECOND,
  });

  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) {
      chunks.push(event.data);
    }
  };

  const frameIntervalMs = 1000 / spec.fps;

  return new Promise<EncodedVideo>((resolve, reject) => {
    recorder.onstop = () => {
      track.stop();
      resolve({
        blob: new Blob(chunks, { type: mime }),
        extension: mime.startsWith("video/mp4") ? "mp4" : "webm",
      });
    };
    recorder.onerror = () => reject(new Error("Recording failed."));

    recorder.start();

    const startedAt = performance.now();
    let index = 0;
    const drawNext = () => {
      try {
        throwIfCancelled();
      } catch (error) {
        reject(error);
        recorder.stop();
        return;
      }
      if (index >= frames.length) {
        recorder.stop();
        return;
      }
      context.drawImage(frames[index], 0, 0);
      // Manual capture mode; in the auto fallback the repaint itself
      // triggers the capture.
      requestFrame?.();
      index += 1;
      onFrame(index);
      // Timed from the start of the recording rather than from this frame, so
      // late timers don't add up and slow the whole video down. After the last
      // frame this waits out its on-screen duration, which the recorder could
      // otherwise truncate.
      const due = startedAt + index * frameIntervalMs;
      setTimeout(drawNext, Math.max(0, due - performance.now()));
    };
    drawNext();
  });
}
