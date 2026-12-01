import { newProject } from '../src/factories';
import type { Media, Project } from '../src/schema';

export function media(id: string, duration = 10, kind: Media['kind'] = 'video'): Media {
  return {
    id, kind, localUri: `file:///m/${id}.mp4`, hash: 'sha256:' + '0'.repeat(64), duration,
    width: 1920, height: 1080, fps: 30, hasAudio: kind !== 'image',
  };
}

export function project(): Project {
  const p = newProject('Test');
  p.id = 'prj_TESTPROJECT01';
  p.media.push(media('med_a', 10), media('med_b', 5), media('med_img', 0, 'image'), media('med_song', 120, 'audio'));
  return p;
}
