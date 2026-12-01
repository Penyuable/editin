import { newProject, timeline, type Media, type Project } from '@klipr/project-model';
import { createEditorStore, type EditorEffects } from '../store/editor';

function media(id: string, duration: number): Media {
  return { id, kind: 'video', localUri: `file:///${id}.mp4`, hash: 'sha256:' + 'a'.repeat(64), duration, width: 1920, height: 1080, fps: 30, hasAudio: true };
}

function setup() {
  const calls = { load: 0, patch: [] as unknown[][], save: [] as Project[] };
  const effects: EditorEffects = {
    load: () => void calls.load++,
    patch: (p) => void calls.patch.push(p),
    save: (p) => void calls.save.push(p),
  };
  const store = createEditorStore(effects);
  const p = newProject('t');
  p.media.push(media('med_a', 10), media('med_b', 4));
  store.getState().open(p);
  return { store, calls };
}

describe('editor store', () => {
  it('runs commands, patches the engine and autosaves every change', () => {
    const { store, calls } = setup();
    const ids = store.getState().run('insert', (d) => timeline.insertVideoClips(d, 'trk_v1', ['med_a', 'med_b'], 0));
    expect(ids).toHaveLength(2);
    expect(calls.load).toBe(1);
    expect(calls.patch).toHaveLength(1);
    expect(calls.save).toHaveLength(1);
    store.getState().run('split', (d) => timeline.splitClip(d, ids![0]!, 3));
    expect(store.getState().doc!.project.tracks[0]!.clips).toHaveLength(3);
    expect(calls.save).toHaveLength(2);
  });

  it('rejected commands change nothing and surface the error', () => {
    const { store, calls } = setup();
    const before = store.getState().doc;
    expect(store.getState().run('bad', (d) => timeline.splitClip(d, 'nope', 1))).toBeUndefined();
    expect(store.getState().doc).toBe(before);
    expect(store.getState().lastError).toMatch(/not found/);
    expect(calls.patch).toHaveLength(0);
  });

  it('undo/redo send inverse/forward patches and save', () => {
    const { store, calls } = setup();
    store.getState().run('insert', (d) => timeline.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    for (let i = 0; i < 55; i++) store.getState().run('rename', (d) => { d.name = `n${i}`; });
    for (let i = 0; i < 55; i++) store.getState().undo();
    expect(store.getState().doc!.project.name).toBe('t');
    expect(store.getState().canUndo()).toBe(true); // the insert is still undoable
    store.getState().redo();
    expect(store.getState().doc!.project.name).toBe('n0');
    expect(calls.patch.length).toBe(1 + 55 + 55 + 1);
    expect(calls.save.at(-1)!.name).toBe('n0');
  });

  it('coalesces a slider drag into one undo step', () => {
    const { store } = setup();
    const [id] = store.getState().run('insert', (d) => timeline.insertVideoClips(d, 'trk_v1', ['med_a'], 0))!;
    for (const v of [0.1, 0.2, 0.3]) store.getState().run('grade', (d) => timeline.setGrade(d, id!, { exposure: v }), { coalesceKey: 'g' });
    store.getState().endGesture();
    store.getState().undo();
    const c = store.getState().doc!.project.tracks[0]!.clips[0]!;
    expect(c.kind === 'video' && c.grade.exposure).toBe(0);
  });
});
