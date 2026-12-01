import { VideoEngine } from '@klipr/engine-js';
import { LIMITS, newId, timeline, type Media } from '@klipr/project-model';
import { Directory, File, Paths } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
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

async function toMedia(uri: string, fileName: string | null | undefined): Promise<Media> {
  const ext = (fileName?.split('.').pop() ?? uri.split('.').pop() ?? 'bin').toLowerCase().slice(0, 5);
  const hash = await VideoEngine.hashFile(uri);
  const dest = new File(mediaDir(), `${hash.slice(7, 39)}.${ext}`);
  if (!dest.exists) await new File(uri).copy(dest);
  const info = await VideoEngine.probeMedia(dest.uri);
  return {
    id: newId('med'), kind: info.kind, localUri: dest.uri, hash, duration: info.duration,
    width: info.width, height: info.height, fps: info.fps, hasAudio: info.hasAudio,
  };
}

/** Pick photos/videos and append them to the main video track at the playhead. */
export async function importFromGallery(onProgress: ImportProgress): Promise<number> {
  const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) return 0;
  const res = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images', 'videos'],
    allowsMultipleSelection: true,
    selectionLimit: LIMITS.maxImportItems,
    quality: 1,
    videoExportPreset: ImagePicker.VideoExportPreset.Passthrough,
  });
  if (res.canceled) return 0;
  const assets = res.assets.slice(0, LIMITS.maxImportItems);
  const media: Media[] = [];
  for (const [i, a] of assets.entries()) {
    onProgress(i, assets.length);
    try {
      media.push(await toMedia(a.uri, a.fileName));
    } catch (e) {
      reportError(e, { op: 'import' });
    }
  }
  onProgress(assets.length, assets.length);
  const store = useEditor.getState();
  const at = store.doc ? Math.max(0, ...store.doc.project.tracks.find((t) => t.id === 'trk_v1')!.clips.map((c) => c.start + (c.kind === 'text' ? c.duration : (c.out - c.in) / c.speed))) : 0;
  store.run('import', (d) => {
    timeline.addMedia(d, media);
    timeline.insertVideoClips(d, 'trk_v1', media.map((m) => m.id), at);
  });
  for (const m of media) void ensureProxy(m);
  return media.length;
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

/** Pick an audio file and add it to an audio track at the playhead. */
export async function importAudio(trackId: string, at: number, role: 'music' | 'sfx'): Promise<void> {
  const res = await DocumentPicker.getDocumentAsync({ type: 'audio/*', copyToCacheDirectory: true });
  if (res.canceled || !res.assets[0]) return;
  const m = await toMedia(res.assets[0].uri, res.assets[0].name);
  useEditor.getState().run('add audio', (d) => {
    timeline.addMedia(d, [m]);
    timeline.insertAudioClip(d, trackId, m.id, at, role);
  });
}

/** Register a recorded voice-over file. */
export async function addVoiceOver(uri: string, trackId: string, at: number): Promise<void> {
  const m = await toMedia(uri, 'voiceover.m4a');
  useEditor.getState().run('voice-over', (d) => {
    timeline.addMedia(d, [m]);
    timeline.insertAudioClip(d, trackId, m.id, at, 'voiceover');
  });
}
