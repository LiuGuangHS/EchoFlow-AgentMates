import { ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Button, Icon, InlineError, Mono, Spinner, useColors } from '../kit'
import { type } from '../palette'
import { Text } from '../Text'
import { PulseRing } from './motion'
import { simulatedPhoneChrome } from '../webChrome'
import { connectionMessage, type ConnectionIssue } from './connectionErrors'
import { remoteBadge } from './connectForm'
import { connectLabels } from './connectLabels'

export type PairingState =
  | { hostname?: string; phase: 'waiting' | 'saving' }
  | { hostname?: string; phase: 'failed'; error: ConnectionIssue }

/**
 * 「等电脑批准」整页：公网配对发出请求后显示，批准后自动保存并进入首页。
 * 被拒、超时、过期等失败用原有文案说明，并给出「重新扫码」。
 */
export function PairingView({
  locale,
  state,
  onCancel,
  onRescan,
}: {
  locale?: string
  state: PairingState
  onCancel(): void
  onRescan(): void
}) {
  const colors = useColors()
  const copy = connectLabels(locale)
  const insets = useSafeAreaInsets()
  // iOS card-style modals report no top inset; keep the layout off the card edge.
  const top = simulatedPhoneChrome ? 47 : Math.max(insets.top, 12)
  const failed = state.phase === 'failed'
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={{ flexGrow: 1, paddingTop: top, gap: 24 }}
    >
      <View style={{ flexGrow: 1, paddingTop: 123 }}>
        <View style={{ alignItems: 'center' }}>
          <View style={{ width: 120, height: 120, alignItems: 'center', justifyContent: 'center' }}>
            {!failed && <PulseRing color={colors.run} />}
            <View
              style={{
                width: 96,
                height: 96,
                borderRadius: 48,
                backgroundColor: colors.card,
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 6px 20px rgba(28,25,23,0.08)',
              }}
            >
              <Icon name="laptop" size={44} color={colors.ink} strokeWidth={1.4} />
            </View>
          </View>
        </View>
        <View style={{ marginTop: 40, marginHorizontal: 28, alignItems: 'center', gap: 10 }}>
          <Text
            accessibilityRole="header"
            style={{ fontSize: 24, lineHeight: 31, fontWeight: '600', color: colors.ink, textAlign: 'center' }}
          >
            {failed ? copy.failed : state.phase === 'saving' ? copy.approved : copy.approve}
          </Text>
          {failed ? (
            <InlineError text={connectionMessage(state.error, locale)} style={{ alignSelf: 'stretch' }} />
          ) : state.phase === 'waiting' ? (
            <Text style={{ ...type.callout, color: colors.ink2, textAlign: 'center' }}>
              {copy.confirm}
            </Text>
          ) : null}
          <View
            style={{
              marginTop: 6,
              minHeight: 30,
              paddingVertical: 6,
              paddingHorizontal: 12,
              borderRadius: 15,
              backgroundColor: colors.fill,
              justifyContent: 'center',
              maxWidth: '100%',
            }}
          >
            <Mono style={{ fontSize: 13, color: colors.ink2, textAlign: 'center' }}>
              {remoteBadge(state, copy)}
            </Mono>
          </View>
        </View>
      </View>
      <View
        style={{
          marginHorizontal: 16,
          marginBottom: Math.max(insets.bottom, 34),
          gap: 14,
          alignItems: 'center',
        }}
      >
        {failed ? (
          <Button title={copy.rescan} size="lg" icon="scan" onPress={onRescan} style={{ alignSelf: 'stretch' }} />
        ) : (
          <>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Spinner size={15} />
              <Text accessibilityLiveRegion="polite" style={{ flexShrink: 1, fontSize: 14, color: colors.ink2, textAlign: 'center' }}>
                {state.phase === 'saving' ? copy.saving : copy.approval}
              </Text>
            </View>
            <Button
              title={copy.cancel}
              variant="outline"
              size="lg"
              onPress={onCancel}
              style={{ alignSelf: 'stretch' }}
            />
          </>
        )}
      </View>
    </ScrollView>
  )
}
