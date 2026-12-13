import { NativeModule, requireNativeModule, requireNativeView } from 'expo';
import type { ComponentType } from 'react';
import type { ViewProps } from 'react-native';
import type {
  EngineEvents,
  EnginePatch,
  EngineStats,
  ExportOptions,
  ExportResult,
  LutInfo,
  MediaInfo,
  PreviewQuality,
  ResolvedAssets,
} from './types';

export * from './types';
export { toEnginePatches } from './patches';

declare class VideoEngineModule extends NativeModule<EngineEvents> {
  /** Replace the whole project (JSON string of Project + resolved assets). */
  loadProject(projectJson: string, resolvedJson: string): Promise<void>;
  /** Apply incremental changes (JSON array of EnginePatch) to the loaded project. */
  applyPatches(patchesJson: string, resolvedJson: string): Promise<void>;
  play(): void;
  pause(): void;
  /** Seek to timeline time (s). `exact=false` allows the nearest key frame during scrubbing. */
  seek(time: number, exact: boolean): void;
  setPreviewQuality(q: PreviewQuality): void;
  /** Retry after a preview error: recreates the preview player at the last position. */
  refreshPreview(): void;
  /** Apply pending visual edits to the paused preview now (skips the rebuild debounce). */
  flushPreview?(): void;
  /** Before/after split for the selected clip (x in 0..1), or -1 to disable. */
  setCompareSplit(clipId: string, x: number): void;
  export(options: ExportOptions): Promise<ExportResult>;
  cancelExport(): void;
  probeMedia(uri: string): Promise<MediaInfo>;
  /** sha256 of a file, computed on a native background thread. */
  hashFile(uri: string): Promise<string>;
  /** Copy a file:// or content:// source to a local file path/URI (atomic, native thread). */
  copyFile(uri: string, destPath: string): Promise<void>;
  /**
   * One-pass import: copy a file:// or content:// source into `dirPath` while hashing it; the
   * file is named after its sha256 (existing copies are reused). Android only for now.
   */
  importFile?(uri: string, dirPath: string, ext: string): Promise<{ hash: string; uri: string }>;
  /** Creates (or reuses) a 720p proxy for >1080p video. Emits onProgress(kind='proxy'). */
  createProxy(uri: string, id: string): Promise<string>;
  /** JPEG thumbnails across the clip, written to the cache dir. */
  generateThumbnails(uri: string, count: number, height: number): Promise<string[]>;
  /** Validates and parses a .cube file natively; copies it into the LUT library dir. */
  importLut(uri: string, destPath: string): Promise<LutInfo>;
  /** Atomic text write: temp file + fsync + rename (WARN-07). */
  writeFileAtomic(path: string, contents: string): Promise<void>;
  getStats(): EngineStats;
  resetStats(): void;
  /** Report of the last native crash (stored on device only), returned once; null if none. */
  takeLastCrash(): string | null;
  /** Leaving the editor: release the preview player (decoders, GL). loadProject rebuilds it. */
  unload(): void;
}

export const VideoEngine = requireNativeModule<VideoEngineModule>('VideoEngine');

/** Native preview surface (SurfaceView on Android, MTKView on iOS). Only one may be mounted. */
export const VideoEngineView: ComponentType<ViewProps> = requireNativeView('VideoEngine');

export function serializeResolved(r: ResolvedAssets): string {
  return JSON.stringify(r);
}

export type { EnginePatch };
