import { VideoEngine, VideoEngineView } from '@klipr/engine-js';
import { ASPECTS, clipEnd, findClip, projectDuration, timeline, type Aspect, type Canvas, type Clip, type Track } from '@klipr/project-model';
import { AudioModule, RecordingPresets, useAudioRecorder } from 'expo-audio';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Alert, AppState, Modal, Pressable, ScrollView, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useEditor } from '../../lib/engine';
import i18n from '../../lib/i18n';
import { addVoiceOver, errorText, importAudio, importFromGallery, MAIN_VIDEO_TRACK } from '../../lib/media';
import { reportError } from '../../lib/sentry';
import { flushSaves, readProject } from '../../lib/storage/projects';
import { AudioPanel, EditPanel, EffectsPanel, TextPanel, TransitionsPanel } from '../../panels/ClipPanels';
import { GradePanel } from '../../panels/GradePanel';
import { PreviewGestures } from '../../preview/PreviewGestures';
import { Timeline, timelineHeight } from '../../timeline/Timeline';
import { Button, Chip, IconButton, Row } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { colors, font, space } from '../../ui/theme';

type Panel = 'edit' | 'color' | 'effects' | 'transitions' | 'text' | 'audio';

export default function Editor() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useTranslation();
  const doc = useEditor((s) => s.doc);
  const selectedId = useEditor((s) => s.selectedClipId);
  // The playhead changes on every engine time update; only TimeLabel and the timeline's
  // UI-thread layer follow it. Handlers read the current value from the store.
  const playing = useEditor((s) => s.playing);
  const store = useEditor.getState();
  const [panel, setPanel] = useState<Panel>('edit');
  const [importing, setImporting] = useState<string | null>(null);
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const [recording, setRecording] = useState(false);
  const { height: screenH } = useWindowDimensions();
  const [rootH, setRootH] = useState(0);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewSettings, setPreviewSettings] = useState(false);

  useEffect(() => {
    let alive = true;
    readProject(id)
      .then((p) => alive && useEditor.getState().open(p))
      .catch((e: unknown) => {
        reportError(e, { op: 'editor.open' });
        if (alive) Alert.alert(i18n.t('crash.screenTitle'), errorText(e), [{ text: i18n.t('common.ok'), onPress: () => router.back() }]);
      });
    const subs = [
      VideoEngine.addListener('onTimeUpdate', (e) => useEditor.getState().setPlayhead(e.time)),
      VideoEngine.addListener('onStateChange', (e) => {
        useEditor.getState().setPlaying(e.state === 'playing');
        // "paused" is also emitted after a successful rebuild, which clears a stale error banner.
        if (e.state === 'playing' || e.state === 'paused') setPreviewError(null);
      }),
      // Preview errors are shown on the preview with a retry, not as a blocking dialog; export
      // errors are handled by the export screen.
      VideoEngine.addListener('onError', (e) => {
        if (e.code.startsWith('E_EXPORT')) return;
        useEditor.getState().setPlaying(false);
        setPreviewError(`${e.code}: ${e.message}`);
      }),
      // Leaving the app (home, another app, screen off) pauses playback and writes pending saves.
      AppState.addEventListener('change', (st) => {
        if (st !== 'active') {
          VideoEngine.pause();
          void flushSaves();
        }
      }),
    ];
    return () => {
      alive = false;
      subs.forEach((s) => s.remove());
      VideoEngine.pause();
      // Frees the preview player's decoders/GL while other screens are shown.
      VideoEngine.unload();
      useEditor.getState().close();
      void flushSaves();
    };
  }, [id]);

  if (!doc || doc.project.id !== id) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color={colors.accent} />
      </View>
    );
  }
  const project = doc.project;
  const selected: Clip | null = selectedId ? safeFind(project, selectedId) : null;

  const seek = (time: number, exact: boolean) => {
    const t2 = Math.min(Math.max(0, time), projectDuration(project));
    store.setPlayhead(t2);
    VideoEngine.seek(t2, exact);
  };

  const split = () => {
    if (!selected) return;
    const playhead = useEditor.getState().playhead;
    if (playhead <= selected.start || playhead >= clipEnd(selected)) {
      Alert.alert(t('editor.playheadOutside'));
      return;
    }
    store.run('split', (d) => timeline.splitClip(d, selected.id, playhead));
  };

  const showFailure = (e: unknown) => Alert.alert(t('editor.importFailed'), errorText(e));

  const doImport = async (trackId = MAIN_VIDEO_TRACK) => {
    if (importing) return;
    setImporting(t('editor.importing', { done: 0, total: '…' }));
    try {
      const r = await importFromGallery((done, total) => setImporting(t('editor.importing', { done, total })), trackId, useEditor.getState().playhead);
      if (r.failed.length > 0) Alert.alert(t('editor.importFailed'), r.failed.slice(0, 5).join('\n'));
    } catch (e) {
      showFailure(e);
    } finally {
      setImporting(null);
    }
  };

  const doImportMusic = async (trackId = 'trk_a1') => {
    if (importing) return;
    setImporting(t('editor.importing', { done: 0, total: 1 }));
    try {
      await importAudio(trackId, useEditor.getState().playhead, 'music');
    } catch (e) {
      showFailure(e);
    } finally {
      setImporting(null);
    }
  };

  const addText = (trackId = 'trk_t1') => {
    const cid = store.run('add text', (d) => timeline.insertTextClip(d, trackId, useEditor.getState().playhead, 'Klipr'));
    if (cid) {
      store.select(cid);
      setPanel('text');
    } else {
      showFailure(useEditor.getState().lastError ?? '');
    }
  };

  const addToTrack = (track: Track) => {
    if (track.type === 'video') void doImport(track.id);
    else if (track.type === 'audio') void doImportMusic(track.id);
    else addText(track.id);
  };

  const toggleRecord = async () => {
    try {
      if (!recording) {
        const perm = await AudioModule.requestRecordingPermissionsAsync();
        if (!perm.granted) {
          Alert.alert(t('editor.micDenied'));
          return;
        }
        await recorder.prepareToRecordAsync();
        recorder.record();
        setRecording(true);
      } else {
        await recorder.stop();
        setRecording(false);
        if (recorder.uri) await addVoiceOver(recorder.uri, 'trk_a2', useEditor.getState().playhead);
      }
    } catch (e) {
      setRecording(false);
      showFailure(e);
    }
  };

  // Vertical space left for the preview and the property panel after the fixed rows. The panel gets
  // about half of what is left (the color panel's sliders used to fall below the visible area on a
  // 6-track project); the preview keeps at least PREVIEW_MIN and at most ~42% of the screen.
  const usable = rootH || screenH;
  const fixed = HEADER_H + TRANSPORT_H + timelineHeight(project) + TOOLBAR_H;
  const room = Math.max(0, usable - fixed);
  const panelFloor = Math.max(0, Math.min(Math.max(PANEL_MIN, Math.round(room * 0.5)), room - PREVIEW_MIN));
  const previewH = Math.round(Math.max(PREVIEW_MIN, Math.min(usable * 0.42, room - panelFloor)));
  const empty = projectDuration(project) <= 0;

  const applyCanvas = (patch: Partial<Canvas>) => {
    store.run('preview canvas', (d) => timeline.setCanvas(d, patch));
    store.endGesture();
  };

  const resetZoom = () => {
    if (!selected || selected.kind !== 'video') return;
    const live = useEditor.getState();
    const local = Math.max(0, Math.min(clipEnd(selected) - selected.start, live.playhead - selected.start));
    live.run('reset zoom', (d) => {
      timeline.setParam(d, selected.id, 'transform.scale', 1, local);
      timeline.setParam(d, selected.id, 'transform.position', [0, 0], local);
    });
    live.endGesture();
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ flex: 1 }} onLayout={(e) => setRootH(Math.round(e.nativeEvent.layout.height))}>
      <Row style={{ height: HEADER_H, paddingHorizontal: space.md, justifyContent: 'space-between' }}>
        <IconButton label="Back" glyph="‹" compact onPress={() => router.back()} />
        <TextInput
          value={project.name}
          onChangeText={(name) => store.run('rename', (d) => timeline.renameProject(d, name), { coalesceKey: 'rename' })}
          onBlur={store.endGesture}
          style={{ flex: 1, marginHorizontal: space.sm, color: colors.text, fontWeight: '600', textAlign: 'center' }}
          accessibilityLabel="project name"
        />
        <IconButton compact label={t('editor.undo')} glyph="↶" disabled={!store.canUndo()} onPress={store.undo} testID="undo" />
        <IconButton compact label={t('editor.redo')} glyph="↷" disabled={!store.canRedo()} onPress={store.redo} testID="redo" />
        <IconButton compact label={t('editor.export')} glyph="⇪" onPress={() => router.push(`/export/${project.id}`)} testID="export" />
      </Row>

      <View style={{ height: previewH, backgroundColor: '#000' }}>
        <VideoEngineView style={{ flex: 1 }} />
        {selected?.kind === 'video' ? <PreviewGestures clipId={selected.id} canvas={project.canvas} /> : null}
        <IconButton
          compact
          icon="crop"
          label={t('preview.customize')}
          onPress={() => setPreviewSettings(true)}
          testID="preview-settings"
          style={{ position: 'absolute', top: 6, right: 6, backgroundColor: 'rgba(0,0,0,0.5)' }}
        />
        {empty && !importing ? (
          <View style={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, alignItems: 'center', justifyContent: 'center' }} pointerEvents="box-none">
            <Pressable
              onPress={() => void doImport()}
              accessibilityRole="button"
              accessibilityLabel={t('editor.addVideo')}
              testID="empty-import"
              style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space.sm, height: 52, paddingHorizontal: space.xl, borderRadius: 26, backgroundColor: colors.accent, opacity: pressed ? 0.7 : 1 })}
            >
              <Icon name="plus" size={22} color={colors.accentText} />
              <Text style={{ color: colors.accentText, fontSize: font.md, fontWeight: '700' }}>{t('editor.addVideo')}</Text>
            </Pressable>
            <Text style={{ color: colors.textDim, marginTop: space.sm, fontSize: font.sm }}>{t('editor.emptyHint')}</Text>
          </View>
        ) : null}
        {importing ? (
          <View style={{ position: 'absolute', top: 8, alignSelf: 'center', maxWidth: '72%', backgroundColor: colors.surface2, padding: 8, borderRadius: 8 }}>
            <Text style={{ color: colors.text }} numberOfLines={2}>{importing}</Text>
          </View>
        ) : null}
        {previewError && !empty ? (
          <View style={{ position: 'absolute', left: space.md, right: space.md, bottom: space.sm, flexDirection: 'row', alignItems: 'center', gap: space.sm, backgroundColor: colors.surface2, padding: space.sm, borderRadius: 8 }} testID="preview-error">
            <Text style={{ color: colors.text, flex: 1, fontSize: font.sm }} numberOfLines={3}>{t('editor.previewError', { msg: previewError })}</Text>
            <Pressable
              onPress={() => {
                setPreviewError(null);
                VideoEngine.refreshPreview();
              }}
              accessibilityRole="button"
              testID="preview-retry"
              style={({ pressed }) => ({ paddingHorizontal: space.md, height: 36, justifyContent: 'center', borderRadius: 18, backgroundColor: colors.accent, opacity: pressed ? 0.7 : 1 })}
            >
              <Text style={{ color: colors.accentText, fontWeight: '700' }}>{t('editor.previewRetry')}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      <Row style={{ height: TRANSPORT_H, justifyContent: 'center' }}>
        <TimeLabel duration={projectDuration(project)} />
        <Pressable
          onPress={() => (playing ? VideoEngine.pause() : VideoEngine.play())}
          accessibilityRole="button"
          accessibilityLabel={playing ? 'Pause' : 'Play'}
          hitSlop={8}
          testID="play"
          style={({ pressed }) => ({ width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface2, opacity: pressed ? 0.6 : 1 })}
        >
          <Icon name={playing ? 'pause' : 'play'} size={22} color={colors.text} />
        </Pressable>
      </Row>

      <Timeline
        project={project}
        selectedId={selectedId}
        onSeek={seek}
        onSelect={store.select}
        onEdit={(label, key, fn) => store.run(label, fn, { coalesceKey: key })}
        onEditEnd={store.endGesture}
        onAddToTrack={addToTrack}
        addLabels={{ video: t('editor.trackAddVideo'), audio: t('editor.trackAddAudio'), text: t('editor.trackAddText') }}
      />

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0, flexShrink: 0, height: TOOLBAR_H }}
        contentContainerStyle={{ paddingHorizontal: space.sm, gap: 4, alignItems: 'center' }}
      >
        <IconButton primary icon="video" label={t('editor.addVideo')} onPress={() => void doImport()} testID="import" />
        <IconButton primary icon="audio" label={t('editor.addAudio')} onPress={() => void doImportMusic()} testID="add-music" />
        <IconButton icon="text" label={t('editor.addText')} onPress={() => addText()} testID="add-text" />
        <IconButton icon={recording ? 'stop' : 'mic'} label={recording ? t('editor.stopRecording') : t('editor.recordVoiceOver')} active={recording} onPress={() => void toggleRecord()} />
        <View style={{ width: 1, height: 32, backgroundColor: colors.border, marginHorizontal: 4 }} />
        <IconButton icon="split" label={t('editor.split')} disabled={!selected} onPress={split} testID="split" />
        <IconButton icon="duplicate" label={t('editor.duplicate')} disabled={!selected} onPress={() => selected && store.run('duplicate', (d) => timeline.duplicateClip(d, selected.id))} />
        <IconButton icon="delete" label={t('editor.delete')} disabled={!selected} onPress={() => { if (selected) { store.run('delete', (d) => timeline.removeClip(d, selected.id)); store.select(null); } }} />
      </ScrollView>

      <View style={{ flex: 1, minHeight: 0, overflow: 'hidden', paddingHorizontal: space.md, paddingTop: space.sm, borderTopWidth: 1, borderColor: colors.border }}>
        {!selected ? (
          <Text style={{ color: colors.textDim, textAlign: 'center', marginTop: space.lg }}>{t('editor.noSelection')}</Text>
        ) : (
          <>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 0, marginBottom: space.sm }} contentContainerStyle={{ gap: space.sm }}>
              {(selected.kind === 'video' ? (['edit', 'color', 'effects', 'transitions', 'audio'] as Panel[]) : selected.kind === 'text' ? (['text', 'edit'] as Panel[]) : (['audio', 'edit'] as Panel[])).map((p) => (
                <Pressable
                  key={p}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: panel === p }}
                  onPress={() => setPanel(p)}
                  testID={`panel-${p}`}
                  style={({ pressed }) => ({ height: 36, paddingHorizontal: space.md, justifyContent: 'center', borderRadius: 18, backgroundColor: panel === p ? colors.surface2 : colors.surface, opacity: pressed ? 0.7 : 1 })}
                >
                  <Text style={{ color: panel === p ? colors.text : colors.textDim, fontSize: font.sm, fontWeight: '600' }}>{t(`editor.${p}`)}</Text>
                </Pressable>
              ))}
            </ScrollView>
            {panel === 'color' && selected.kind === 'video' && <GradePanel clip={selected} />}
            {panel === 'effects' && selected.kind === 'video' && <EffectsPanel clip={selected} />}
            {panel === 'transitions' && selected.kind === 'video' && <TransitionsPanel clip={selected} />}
            {panel === 'text' && selected.kind === 'text' && <TextPanel clip={selected} />}
            {panel === 'audio' && selected.kind !== 'text' && <AudioPanel clip={selected} />}
            {(panel === 'edit' || (panel === 'text' && selected.kind !== 'text') || (['color', 'effects', 'transitions'].includes(panel) && selected.kind !== 'video')) && <EditPanel clip={selected} />}
          </>
        )}
      </View>
      </View>

      <Modal visible={previewSettings} transparent animationType="fade" onRequestClose={() => setPreviewSettings(false)}>
        <Pressable
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' }}
          onPress={() => setPreviewSettings(false)}
          accessible={false}
        >
          {/* Swallow taps so pressing inside the sheet does not close it. */}
          <Pressable
            style={{ backgroundColor: colors.surface, borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: space.lg, paddingBottom: space.xl, gap: space.md }}
            onPress={() => {}}
            accessible={false}
          >
            <Row style={{ justifyContent: 'space-between' }}>
              <Text style={{ color: colors.text, fontSize: font.lg, fontWeight: '700' }}>{t('preview.title')}</Text>
              <IconButton compact glyph="✕" label={t('common.close')} onPress={() => setPreviewSettings(false)} testID="preview-settings-close" />
            </Row>

            <Text style={{ color: colors.textDim, fontSize: font.sm }}>{t('preview.aspect')}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: space.sm }}>
              {(Object.keys(ASPECTS) as Aspect[]).map((a) => {
                const dims = ASPECTS[a];
                const active = project.canvas.width === dims.width && project.canvas.height === dims.height;
                return <Chip key={a} label={a} active={active} onPress={() => applyCanvas({ width: dims.width, height: dims.height })} testID={`preview-aspect-${a}`} />;
              })}
            </ScrollView>

            <Text style={{ color: colors.textDim, fontSize: font.sm }}>{t('preview.background')}</Text>
            <Row>
              {PREVIEW_BACKGROUNDS.map((bg) => (
                <Pressable
                  key={bg}
                  accessibilityRole="button"
                  accessibilityLabel={bg}
                  accessibilityState={{ selected: project.canvas.background.toLowerCase() === bg }}
                  onPress={() => applyCanvas({ background: bg })}
                  testID={`preview-bg-${bg.slice(1, 7)}`}
                  style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: bg, borderWidth: 2, borderColor: project.canvas.background.toLowerCase() === bg ? colors.accent : colors.border }}
                />
              ))}
            </Row>

            <Row style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <Button compact label={t('preview.resetZoom')} disabled={selected?.kind !== 'video'} onPress={resetZoom} testID="preview-reset-zoom" />
              <Text style={{ color: colors.textDim, fontSize: font.sm, flex: 1, marginLeft: space.md }}>{t('preview.zoomHint')}</Text>
            </Row>
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

/** Background colors for the canvas behind the clips (RGBA, same format as project.canvas.background). */
const PREVIEW_BACKGROUNDS = ['#000000ff', '#ffffffff', '#f2f2f2ff', '#111827ff', '#1d4ed8ff', '#16a34aff'];

const HEADER_H = 56;
const TRANSPORT_H = 48;
const TOOLBAR_H = 64;
const PREVIEW_MIN = 72;
const PANEL_MIN = 150;

/** The only part of the editor screen that re-renders on playback time updates. */
function TimeLabel({ duration }: { duration: number }) {
  const playhead = useEditor((s) => s.playhead);
  return (
    <Text style={{ color: colors.textDim, fontVariant: ['tabular-nums'] }}>
      {playhead.toFixed(2)} / {duration.toFixed(2)}s
    </Text>
  );
}

function safeFind(p: Parameters<typeof findClip>[0], id: string): Clip | null {
  try {
    return findClip(p, id).clip;
  } catch {
    return null;
  }
}
