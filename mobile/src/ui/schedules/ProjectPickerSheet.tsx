import { useState } from 'react'
import { View } from 'react-native'
import type { RecentProject } from '../../core/newTask'
import {
  Button,
  FieldRow,
  Group,
  Icon,
  InlineError,
  ListRow,
  Loading,
  Mono,
  SectionHeader,
  Separator,
  Sheet,
  useColors,
} from '../kit'
import { type } from '../palette'

/** 本机只选择默认项目和最近项目，电脑也可手动输入路径。 */
export function ProjectPickerSheet({
  local,
  visible,
  value,
  projects,
  loading,
  error,
  onPick,
  onClose,
}: {
  local: boolean
  visible: boolean
  value: string | null
  projects: RecentProject[]
  loading: boolean
  error: string
  onPick(path: string | null): void
  onClose(): void
}) {
  const colors = useColors()
  const known = value === null || projects.some((project) => project.realPath === value)
  const [manual, setManual] = useState(known ? '' : (value ?? ''))
  const check = (selected: boolean) =>
    selected ? <Icon name="check" size={18} color={colors.run} strokeWidth={2.4} /> : null
  const applyManual = () => {
    const path = manual.trim()
    if (path) onPick(path)
  }
  return (
    <Sheet visible={visible} onClose={onClose} title="选择项目">
      <Group>
        {local && (
          <ListRow title="默认项目" trailing={check(value === null)} onPress={() => onPick(null)} />
        )}
        {projects.map((project, index) => (
          <View key={project.realPath}>
            {local || index > 0 ? <Separator /> : null}
            <ListRow
              title={project.projectName}
              subtitle={local ? undefined : (
                <Mono numberOfLines={1} style={{ ...type.caption, color: colors.ink3 }}>
                  {project.realPath}
                </Mono>
              )}
              trailing={check(value === project.realPath)}
              accessibilityLabel={project.projectName}
              onPress={() => onPick(project.realPath)}
            />
          </View>
        ))}
      </Group>
      {loading && <Loading />}
      <InlineError text={error} />
      {!local && (
        <>
          <SectionHeader title="手动输入路径" style={{ paddingTop: 10, paddingBottom: 0 }} />
          <Group>
            <FieldRow
              label="路径"
              mono
              value={manual}
              onChangeText={setManual}
              placeholder="/Users/you/project"
              returnKeyType="done"
              onSubmitEditing={applyManual}
            />
          </Group>
          <Button
            title="使用这个路径"
            variant="secondary"
            disabled={!manual.trim()}
            onPress={applyManual}
          />
        </>
      )}
    </Sheet>
  )
}
