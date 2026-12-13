import { newProject, type Aspect } from '@klipr/project-model';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, FlatList, Pressable, Text, View } from 'react-native';
import { useSession } from '../lib/auth';
import { deleteProject, listProjects, saveProject, type ProjectRow } from '../lib/storage/projects';
import { resolveConflict, useSync } from '../lib/sync';
import { Button, Row, Segmented } from '../ui/controls';
import { colors, font, space } from '../ui/theme';

export default function Projects() {
  const { t } = useTranslation();
  const [rows, setRows] = useState<ProjectRow[]>([]);
  const [aspect, setAspect] = useState<Aspect>('9:16');
  const me = useSession((s) => s.me);
  const conflicts = useSync((s) => s.conflicts);

  const reload = useCallback(() => void listProjects().then(setRows), []);
  useFocusEffect(reload);

  const create = async () => {
    const p = newProject(t('projects.untitled'), aspect);
    await saveProject(p);
    router.push(`/editor/${p.id}`);
  };

  return (
    <View style={{ flex: 1, padding: space.lg, gap: space.md }}>
      <Row style={{ justifyContent: 'space-between' }}>
        <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{t('projects.title')}</Text>
        <Row>
          <Button label={me ? (me.pro ? t('account.pro') : t('account.free')) : t('account.login')} onPress={() => router.push('/account')} testID="account" />
          <Button label="⚙" onPress={() => router.push('/settings')} testID="settings" />
        </Row>
      </Row>
      {conflicts.map((c) => (
        <View key={c.projectId} style={{ backgroundColor: colors.surface2, padding: space.md, borderRadius: 10, gap: space.sm }}>
          <Text style={{ color: colors.text }}>{c.deleted ? t('sync.deletedElsewhere') : t('sync.conflictTitle')}</Text>
          <Row style={{ flexWrap: 'wrap' }}>
            <Button label={t('sync.keepMine')} onPress={() => void resolveConflict(c, 'mine').then(reload)} />
            <Button label={t('sync.keepServer')} onPress={() => void resolveConflict(c, 'server').then(reload)} />
            <Button label={t('sync.keepBoth')} onPress={() => void resolveConflict(c, 'both').then(reload)} />
          </Row>
        </View>
      ))}
      <Text style={{ color: colors.textDim }}>{t('projects.aspect')}</Text>
      <Segmented<Aspect> value={aspect} onChange={setAspect} options={(['9:16', '1:1', '16:9', '4:5', '3:4'] as Aspect[]).map((a) => ({ value: a, label: a }))} />
      <Button label={`+ ${t('projects.new')}`} kind="primary" onPress={() => void create()} testID="new-project" />
      <FlatList
        data={rows}
        keyExtractor={(r) => r.id}
        ListEmptyComponent={<Text style={{ color: colors.textDim, marginTop: space.xl, textAlign: 'center' }}>{t('projects.empty')}</Text>}
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={item.name}
            onPress={() => router.push(`/editor/${item.id}`)}
            onLongPress={() =>
              Alert.alert(item.name, t('projects.deleteConfirm'), [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('common.delete'), style: 'destructive', onPress: () => void deleteProject(item.id).then(reload) },
              ])
            }
            style={{ padding: space.lg, backgroundColor: colors.surface, borderRadius: 12, marginBottom: space.sm }}
          >
            <Text style={{ color: colors.text, fontSize: font.lg, fontWeight: '600' }}>{item.name}</Text>
            <Text style={{ color: colors.textDim }}>
              {item.duration.toFixed(1)}s · {new Date(item.updated_at).toLocaleString()}
            </Text>
          </Pressable>
        )}
      />
    </View>
  );
}
