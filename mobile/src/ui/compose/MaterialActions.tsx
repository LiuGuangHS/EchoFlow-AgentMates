import { Pressable, View } from 'react-native'
import { Text } from '../Text'
import { Icon, Spinner, useColors, type IconName } from '../kit'

export type MaterialKind = 'photos' | 'camera' | 'file'
const materials: { kind: MaterialKind; title: string; icon: IconName }[] = [
  { kind: 'photos', title: '相册', icon: 'image' },
  { kind: 'camera', title: '拍照', icon: 'camera' },
  { kind: 'file', title: '文件', icon: 'file' },
]

export type MaterialProps = {
  images?: boolean
  picking: MaterialKind | null
  onPick(kind: MaterialKind): void
}

export function MaterialActions({ images = true, picking, onPick }: MaterialProps) {
  const colors = useColors()
  return (
    <View style={{ flexDirection: 'row', gap: 8, paddingTop: 2 }}>
      {materials.filter(material => images || material.kind === 'file').map((material) => (
        <Pressable
          key={material.kind}
          accessibilityRole="button"
          accessibilityLabel={material.kind === 'camera' ? '拍照添加' : `从${material.title}添加`}
          accessibilityState={{ disabled: !!picking, busy: picking === material.kind }}
          disabled={!!picking}
          onPress={() => onPick(material.kind)}
          style={({ pressed }) => ({
            flex: 1,
            height: 44,
            borderRadius: 12,
            backgroundColor: colors.card,
            boxShadow: `inset 0 0 0 1px ${colors.hair}`,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 7,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          {picking === material.kind ? <Spinner size={18} /> : <Icon name={material.icon} size={18} color={colors.ink2} />}
          <Text style={{ fontSize: 14, color: colors.ink }}>{material.title}</Text>
        </Pressable>
      ))}
    </View>
  )
}
