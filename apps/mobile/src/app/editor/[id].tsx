import { VideoEngine, VideoEngineView } from '@klipr/engine-js';
import { clipEnd, findClip, projectDuration, timeline, type Clip } from '@klipr/project-model';
import { AudioModule, RecordingPresets, useAudioRecorder } from 'expo-audio';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Alert, ScrollView, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useEditor } from '../../lib/engine';
import { addVoiceOver, importAudio, importFromGallery } from '../../lib/media';
import { readProject } from '../../lib/storage/projects';
import { AudioPanel, EditPanel, EffectsPanel, TextPanel, TransitionsPanel } from '../../panels/ClipPanels';
import { GradePanel } from '../../panels/GradePanel';
import { Timeline } from '../../timeline/Timeline';
import { IconButton, Row } from '../../ui/controls';
import { colors, space } from '../../ui/theme';

type Panel = 'edit' | 'color' | 'effects' | 'transitions' | 'text' | 'audio';

export default function Editor() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useTranslation();
  const doc = useEditor((s) => s.doc);
  const selectedId = useEditor((s) => s.selectedClipId);
  const playhead = useEditor((s) => s.playhead);
  const playing = useEditor((s) => s.playing);
  const store = useEditor.getState();
  const [panel, setPanel] = useState<Panel>('edit');
  const [importing, setImporting] = useState<string | null>(null);
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const [recording, setRecording] = useState(false);
  const { height: screenH } = useWindowDimensions();

  useEffect(() => {
    let alive = true;
    void readProject(id).then((p) => alive && useEditor.getState().open(p));
    const subs = [
      VideoEngine.addListener('onTimeUpdate', (e) => useEditor.getState().setPlayhead(e.time)),
      VideoEngine.addListener('onStateChange', (e) => useEditor.getState().setPlaying(e.state === 'playing')),
      VideoEngine.addListener('onError', (e) => {
        if (e.code !== 'E_EXPORT_CANCELLED') Alert.alert(e.code, e.message);
      }),
    ];
    return () => {
      alive = false;
      subs.forEach((s) => s.remove());
      VideoEngine.pause();
      useEditor.getState().close();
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
    if (playhead <= selected.start || playhead >= clipEnd(selected)) {
      Alert.alert(t('editor.playheadOutside'));
      return;
    }
    store.run('split', (d) => timeline.splitClip(d, selected.id, playhead));
  };

  const showFailure = (e: unknown) => Alert.alert(t('editor.importFailed'), e instanceof Error ? e.message : String(e));

  const doImport = async () => {
    setImporting(t('editor.importing', { done: 0, total: '…' }));
    try {
      const r = await importFromGallery((done, total) => setImporting(t('editor.importing', { done, total })));
      if (r.failed.length > 0) Alert.alert(t('editor.importFailed'), r.failed.slice(0, 5).join('\n'));
    } catch (e) {
      showFailure(e);
    } finally {
      setImporting(null);
    }
  };

  const doImportMusic = async () => {
    setImporting(t('editor.importing', { done: 0, total: 1 }));
    try {
      await importAudio('trk_a1', playhead, 'music');
    } catch (e) {
      showFailure(e);
    } finally {
      setImporting(null);
    }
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
        if (recorder.uri) await addVoiceOver(recorder.uri, 'trk_a2', playhead);
      }
    } catch (e) {
      setRecording(false);
      showFailure(e);
    }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <Row style={{ paddingHorizontal: space.md, justifyContent: 'space-between' }}>
        <IconButton label="Back" glyph="‹" onPress={() => router.back()} />
        <TextInput
          value={project.name}
          onChangeText={(name) => store.run('rename', (d) => timeline.renameProject(d, name), { coalesceKey: 'rename' })}
          onBlur={store.endGesture}
          style={{ flex: 1, color: colors.text, fontWeight: '600', textAlign: 'center' }}
          accessibilityLabel="project name"
        />
        <IconButton label={t('editor.undo')} glyph="↶" disabled={!store.canUndo()} onPress={store.undo} testID="undo" />
        <IconButton label={t('editor.redo')} glyph="↷" disabled={!store.canRedo()} onPress={store.redo} testID="redo" />
        <IconButton label={t('editor.export')} glyph="⇪" onPress={() => router.push(`/export/${project.id}`)} testID="export" />
      </Row>

      <View style={{ height: Math.max(180, Math.round(screenH * 0.3)), backgroundColor: '#000' }}>
        <VideoEngineView style={{ flex: 1 }} />
        {importing ? (
          <View style={{ position: 'absolute', bottom: 8, alignSelf: 'center', backgroundColor: colors.surface2, padding: 8, borderRadius: 8 }}>
            <Text style={{ color: colors.text }}>{importing}</Text>
          </View>
        ) : null}
      </View>

      <Row style={{ justifyContent: 'center', paddingVertical: 4 }}>
        <Text style={{ color: colors.textDim, fontVariant: ['tabular-nums'] }}>
          {playhead.toFixed(2)} / {projectDuration(project).toFixed(2)}s
        </Text>
        <IconButton label={playing ? 'Pause' : 'Play'} glyph={playing ? '❚❚' : '▶'} onPress={() => (playing ? VideoEngine.pause() : VideoEngine.play())} testID="play" />
      </Row>

      <Timeline
        project={project}
        playhead={playhead}
        selectedId={selectedId}
        onSeek={seek}
        onSelect={store.select}
        onEdit={(label, key, fn) => store.run(label, fn, { coalesceKey: key })}
        onEditEnd={store.endGesture}
      />

      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: space.sm, gap: 2 }}>
        <IconButton label={t('editor.import')} glyph="＋" onPress={() => void doImport()} testID="import" />
        <IconButton label={t('editor.split')} glyph="✂" disabled={!selected} onPress={split} testID="split" />
        <IconButton label={t('editor.duplicate')} glyph="⧉" disabled={!selected} onPress={() => selected && store.run('duplicate', (d) => timeline.duplicateClip(d, selected.id))} />
        <IconButton label={t('editor.delete')} glyph="🗑" disabled={!selected} onPress={() => { if (selected) { store.run('delete', (d) => timeline.removeClip(d, selected.id)); store.select(null); } }} />
        <IconButton label={t('editor.addText')} glyph="T" onPress={() => { const cid = store.run('add text', (d) => timeline.insertTextClip(d, 'trk_t1', playhead, 'Klipr')); if (cid) { store.select(cid); setPanel('text'); } }} />
        <IconButton label={t('editor.addMusic')} glyph="♪" onPress={() => void doImportMusic()} testID="add-music" />
        <IconButton label={recording ? t('editor.stopRecording') : t('editor.recordVoiceOver')} glyph={recording ? '■' : '🎙'} active={recording} onPress={() => void toggleRecord()} />
      </ScrollView>

      <View style={{ flex: 1, minHeight: 160, paddingHorizontal: space.md, paddingTop: space.sm, borderTopWidth: 1, borderColor: colors.border }}>
        {!selected ? (
          <Text style={{ color: colors.textDim, textAlign: 'center', marginTop: space.lg }}>{t('editor.noSelection')}</Text>
        ) : (
          <>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, marginBottom: space.sm }} contentContainerStyle={{ gap: 2 }}>
              {(selected.kind === 'video' ? (['edit', 'color', 'effects', 'transitions', 'audio'] as Panel[]) : selected.kind === 'text' ? (['text', 'edit'] as Panel[]) : (['audio', 'edit'] as Panel[])).map((p) => (
                <IconButton key={p} label={t(`editor.${p}`)} glyph="•" active={panel === p} onPress={() => setPanel(p)} testID={`panel-${p}`} />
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
    </SafeAreaView>
  );
}

function safeFind(p: Parameters<typeof findClip>[0], id: string): Clip | null {
  try {
    return findClip(p, id).clip;
  } catch {
    return null;
  }
}
