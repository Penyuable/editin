import { VideoEngine } from '@klipr/engine-js';
import { LIMITS, newId, timeline, type Media } from '@klipr/project-model';
import { Directory, File, Paths } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import i18n from './i18n';
import { reportError } from './sentry';
import { useEditor } from './engine';

/**
 * Import (F-01 / TUGAS 3.4): media is copied into app storage so it survives picker-cache
 * cleanup; it never leaves the device unless the user enables backup (WARN-05).
 * Probing, hashing and proxy creation all run natively off the JS thread (WARN-09).
 */
const mediaDir = () => {
  const d = new Directory(Paths.document, 'media');
  if (!d.exists) d.create({ intermediates: true });
  return d;
};

export type ImportProgress = (done: number, total: number) => void;

/** The main (bottom) video track; imports are appended to it by default. */
export const MAIN_VIDEO_TRACK = 'trk_v1';

const EXT_BY_MIME: Record<string, string> = {
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/3gpp': '3gp', 'video/webm': 'webm', 'video/x-matroska': 'mkv',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav',
  'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/amr': 'amr', 'audio/3gpp': '3gp',
};

/** File extension from the name when it has a real one, otherwise from the MIME type. */
export function extensionFor(fileName: string | null | undefined, mimeType: string | null | undefined): string {
  const fromName = fileName && /\.([A-Za-z0-9]{2,5})$/.exec(fileName)?.[1];
  if (fromName) return fromName.toLowerCase();
  const mime = (mimeType ?? '').toLowerCase();
  return EXT_BY_MIME[mime] ?? (mime.startsWith('video/') ? 'mp4' : mime.startsWith('audio/') ? 'm4a' : mime.startsWith('image/') ? 'jpg' : 'bin');
}

async function toMedia(uri: string, fileName: string | null | undefined, mimeType: string | null | undefined): Promise<Media> {
  const ext = extensionFor(fileName, mimeType);
  // Probe the source first: media this device cannot decode is rejected before anything is
  // copied (the native probe also checks that a decoder exists for the codec and size).
  const info = await VideoEngine.probeMedia(uri);
  let hash: string;
  let localUri: string;
  if (VideoEngine.importFile) {
    // One pass: copy + hash together (native, off the JS thread).
    ({ hash, uri: localUri } = await VideoEngine.importFile(uri, mediaDir().uri, ext));
  } else {
    hash = await VideoEngine.hashFile(uri);
    const dest = new File(mediaDir(), `${hash.slice(7, 39)}.${ext}`);
    // Native copy handles file:// and content:// URIs alike (picker results vary by device).
    if (!dest.exists) await VideoEngine.copyFile(uri, dest.uri);
    localUri = dest.uri;
  }
  return {
    id: newId('med'), kind: info.kind, localUri, hash, duration: info.duration,
    width: info.width, height: info.height, fps: info.fps, hasAudio: info.hasAudio,
  };
}

export type ImportResult = { added: number; failed: string[] };

/** User-facing reason; unsupported formats get a translated explanation plus the detail. */
export function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'E_UNSUPPORTED_FORMAT') {
    return `${i18n.t('editor.unsupportedFormat')} (${msg})`;
  }
  return msg;
}

/**
 * Pick photos/videos and add them to a video track: appended to the main track, or placed at
 * the playhead (else after the last clip) on an overlay track. Uses the system Photo Picker,
 * which needs no storage permission on Android 13+ (older versions fall back to the system
 * picker, which grants access to the chosen items itself), so a denied permission never blocks.
 */
export async function importFromGallery(onProgress: ImportProgress, trackId = MAIN_VIDEO_TRACK, playhead = 0): Promise<ImportResult> {
  const res = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images', 'videos'],
    allowsMultipleSelection: true,
    selectionLimit: LIMITS.maxImportItems,
    quality: 1,
  });
  if (res.canceled) return { added: 0, failed: [] };
  const assets = res.assets.slice(0, LIMITS.maxImportItems);
  const media: Media[] = [];
  const failed: string[] = [];
  for (const [i, a] of assets.entries()) {
    onProgress(i, assets.length);
    try {
      media.push(await toMedia(a.uri, a.fileName, a.mimeType ?? (a.type === 'video' ? 'video/mp4' : a.type === 'image' ? 'image/jpeg' : null)));
    } catch (e) {
      failed.push(`${a.fileName ?? `#${i + 1}`}: ${errorText(e)}`);
      reportError(e, { op: 'import' });
    }
  }
  onProgress(assets.length, assets.length);
  if (media.length === 0) return { added: 0, failed };
  const store = useEditor.getState();
  const track = store.doc?.project.tracks.find((t) => t.id === trackId);
  const end = track ? Math.max(0, ...track.clips.map((c) => c.start + (c.kind === 'text' ? c.duration : (c.out - c.in) / c.speed))) : 0;
  const starts = trackId === MAIN_VIDEO_TRACK ? [end] : [playhead, end];
  for (const at of starts) {
    const ids = store.run('import', (d) => {
      timeline.addMedia(d, media);
      return timeline.insertVideoClips(d, trackId, media.map((m) => m.id), at);
    });
    if (ids) {
      for (const m of media) void ensureProxy(m);
      return { added: media.length, failed };
    }
  }
  return { added: 0, failed: [...failed, useEditor.getState().lastError ?? 'no room on this track'] };
}

/** Sources taller than 1080p get a 720p proxy for preview (WARN-10). */
export async function ensureProxy(m: Media): Promise<void> {
  if (m.kind !== 'video' || Math.min(m.width, m.height) <= 1080 || m.proxyUri) return;
  try {
    const proxyUri = await VideoEngine.createProxy(m.localUri, m.id);
    useEditor.getState().run('proxy', (d) => {
      const target = d.media.find((x) => x.id === m.id);
      if (target) target.proxyUri = proxyUri;
    });
  } catch (e) {
    reportError(e, { op: 'proxy' });
  }
}

/**
 * Insert an audio clip at `at` on the first audio track (preferring `preferredTrackId`) that has
 * room, so adding music never fails just because the playhead sits over an existing clip.
 */
function insertAudio(m: Media, preferredTrackId: string, at: number, role: 'music' | 'sfx' | 'voiceover', label: string): void {
  const store = useEditor.getState();
  const tracks = store.doc?.project.tracks.filter((t) => t.type === 'audio') ?? [];
  const order = [...tracks.filter((t) => t.id === preferredTrackId), ...tracks.filter((t) => t.id !== preferredTrackId)];
  for (const t of order) {
    const end = Math.max(0, ...t.clips.map((c) => (c.kind === 'audio' ? c.start + (c.out - c.in) / c.speed : 0)));
    for (const start of [at, end]) {
      const id = store.run(label, (d) => {
        timeline.addMedia(d, [m]);
        return timeline.insertAudioClip(d, t.id, m.id, start, role);
      });
      if (id) return;
    }
  }
  throw new Error(useEditor.getState().lastError ?? 'no room on the audio tracks');
}

/** Pick an audio file and add it to an audio track at the playhead. Throws on failure. */
export async function importAudio(trackId: string, at: number, role: 'music' | 'sfx'): Promise<boolean> {
  const res = await DocumentPicker.getDocumentAsync({ type: ['audio/*'], copyToCacheDirectory: true, multiple: false });
  if (res.canceled || !res.assets[0]) return false;
  const a = res.assets[0];
  const m = await toMedia(a.uri, a.name, a.mimeType ?? 'audio/mpeg');
  if (m.kind !== 'audio' && !m.hasAudio) throw new Error('this file has no audio track');
  insertAudio(m, trackId, at, role, 'add audio');
  return true;
}

/** Register a recorded voice-over file. */
export async function addVoiceOver(uri: string, trackId: string, at: number): Promise<void> {
  const m = await toMedia(uri, 'voiceover.m4a', 'audio/mp4');
  insertAudio(m, trackId, at, 'voiceover', 'voice-over');
}
