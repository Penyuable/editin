/**
 * Contract between the app and the native VideoEngine (Android: packages/engine-android,
 * iOS: packages/engine-ios). Only JSON and small events cross the bridge — video frames never
 * do (WARN-01).
 */

/** Resources the engine needs that are not part of the saved project. */
export type ResolvedAssets = {
  /** LUT asset id -> local file URI of the .cube file. */
  luts: Record<string, string>;
  /** Font asset id -> local file URI of the font file. */
  fonts: Record<string, string>;
};

/** One RFC 6902-style operation produced from Immer patches (path as segments). */
export type EnginePatch = { op: 'add' | 'replace' | 'remove'; path: (string | number)[]; value?: unknown };

export type PreviewQuality = 'auto' | 'proxy' | 'full';

export type ExportOptions = {
  width: number;
  height: number;
  fps: 24 | 30 | 60;
  codec: 'h264' | 'hevc';
  /** Bits per second; 0 = engine default for resolution/fps. */
  bitrate: number;
  /** Burn a watermark (Free tier). Decided by the server-side entitlement (WARN-04). */
  watermark: boolean;
  /** Output file URI (in app cache); the app copies it to the gallery afterwards. */
  outputUri: string;
};

export type ExportResult = { uri: string; durationMs: number; codec: 'h264' | 'hevc'; usedFallback: boolean };

export type MediaInfo = {
  kind: 'video' | 'image' | 'audio';
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  rotation: number;
  codec: string;
};

export type LutInfo = { title: string; size: number; path: string };

export type EngineStats = {
  /** Rendered preview frames per second over the last second. */
  fps: number;
  /** Frames the renderer was late for since stats were last reset. */
  droppedFrames: number;
  renderedFrames: number;
  /** Process resident memory (MB). */
  memoryMb: number;
  /** Average GPU+CPU time to render one preview frame (ms). */
  frameTimeMs: number;
  /** Seek-to-first-frame latency of the last seek (ms). */
  lastSeekMs: number;
  thermal: 'nominal' | 'fair' | 'serious' | 'critical';
  previewHeight: number;
  device: string;
};

export type ProgressEvent = { kind: 'export' | 'proxy' | 'thumbnails'; id: string; progress: number };
export type ErrorEvent = { code: string; message: string; recoverable: boolean; id?: string };
export type TimeEvent = { time: number };
export type StateEvent = { state: 'idle' | 'playing' | 'paused' | 'ended' | 'exporting' };

export type EngineEvents = {
  onProgress: (e: ProgressEvent) => void;
  onError: (e: ErrorEvent) => void;
  onTimeUpdate: (e: TimeEvent) => void;
  onStateChange: (e: StateEvent) => void;
};

export type EngineErrorCode =
  | 'E_PROJECT_INVALID'
  | 'E_MEDIA_MISSING'
  | 'E_DECODER'
  | 'E_ENCODER'
  | 'E_EXPORT_CANCELLED'
  | 'E_LUT_INVALID'
  | 'E_IO'
  | 'E_GPU';
