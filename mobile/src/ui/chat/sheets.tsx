import type { ReactNode } from 'react'
import { View } from 'react-native'
import { attachmentName, formatBytes, type EditMaterial } from '../../core/chatComposer'
import { Text } from '../Text'
import {
  Button,
  Callout,
  Footnote,
  InlineError,
  Input,
  Sheet,
  TextButton,
  type,
  useColors,
} from '../kit'

/** 回退稿同款的弹层头：20 号标题 + 一行说明。 */
function SheetHeading({ title, detail }: { title: string; detail?: string }) {
  const colors = useColors()
  return (
    <View style={{ gap: 4, paddingHorizontal: 4, paddingTop: 4 }}>
      <Text accessibilityRole="header" style={[type.title, { color: colors.ink }]}>
        {title}
      </Text>
      {detail ? (
        <Text style={{ ...type.sub, color: colors.ink2 }}>{detail}</Text>
      ) : null}
    </View>
  )
}

function SheetButtons({
  confirmLabel,
  onCancel,
  onConfirm,
  destructive,
  busy,
  disabled,
}: {
  confirmLabel: string
  onCancel(): void
  onConfirm(): void
  destructive?: boolean
  busy?: boolean
  disabled?: boolean
}) {
  return (
    <View style={{ flexDirection: 'row', gap: 8, paddingTop: 4 }}>
      <Button title="取消" variant="secondary" size="lg" onPress={onCancel} disabled={busy} style={{ flex: 1 }} />
      <Button
        title={confirmLabel}
        variant={destructive ? 'destructive' : 'primary'}
        size="lg"
        busy={busy}
        disabled={disabled}
        onPress={onConfirm}
        style={{ flex: 1 }}
      />
    </View>
  )
}

/** 需要再确认一次的操作（停止、删除）：每次打开都是全新的确认。 */
export function ConfirmSheet({
  visible,
  onClose,
  title,
  message,
  confirmLabel,
  destructive,
  busy,
  disabled,
  error,
  onConfirm,
  children,
}: {
  visible: boolean
  onClose(): void
  title: string
  message: string
  confirmLabel: string
  destructive?: boolean
  busy?: boolean
  disabled?: boolean
  error?: string
  onConfirm(): void
  children?: ReactNode
}) {
  return (
    <Sheet visible={visible} onClose={onClose} dismissable={!busy}>
      <SheetHeading title={title} detail={message} />
      {children}
      <InlineError text={error} />
      <SheetButtons
        confirmLabel={confirmLabel}
        destructive={destructive}
        busy={busy}
        disabled={disabled}
        onCancel={onClose}
        onConfirm={onConfirm}
      />
    </Sheet>
  )
}

export function RenameSheet({
  visible,
  onClose,
  value,
  onChange,
  busy,
  error,
  onSave,
}: {
  visible: boolean
  onClose(): void
  value: string
  onChange(value: string): void
  busy: boolean
  error?: string
  onSave(): void
}) {
  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dismissable={!busy}
      title="重命名"
      left={<TextButton title="取消" onPress={onClose} disabled={busy} />}
    >
      <Input
        variant="card"
        value={value}
        onChangeText={onChange}
        accessibilityLabel="会话名称"
        placeholder="会话名称"
        editable={!busy}
        selectTextOnFocus
        autoFocus
      />
      <InlineError text={error} />
      <Button title="保存" size="lg" busy={busy} disabled={!value.trim()} onPress={onSave} />
    </Sheet>
  )
}

/** 可以选中任意一段的全文。 */
export function SelectTextSheet({
  visible,
  onClose,
  text,
  onCopy,
}: {
  visible: boolean
  onClose(): void
  text: string
  onCopy(): void
}) {
  const colors = useColors()
  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      title="选择文字"
      left={<TextButton title="完成" strong onPress={onClose} />}
      right={<TextButton title="复制全部" onPress={onCopy} />}
    >
      <View style={{ backgroundColor: colors.card, borderRadius: 16, padding: 14 }}>
        <Text selectable style={{ ...type.reading, color: colors.ink }}>
          {text || '这条消息只有附件，没有文字。'}
        </Text>
      </View>
    </Sheet>
  )
}

/** 编辑后重新发送：沿用对话回退，电脑上的文件不动。 */
export function EditResendSheet({
  visible,
  onClose,
  value,
  onChange,
  removed,
  busy,
  submitted,
  retryOnly,
  materials,
  onReplace,
  onReview,
  disabled,
  disabledReason,
  error,
  onConfirm,
}: {
  visible: boolean
  onClose(): void
  value: string
  onChange(value: string): void
  removed: number
  busy: boolean
  submitted?: boolean
  retryOnly?: boolean
  materials?: EditMaterial[]
  onReplace(index: number): void
  onReview?(): void
  disabled: boolean
  disabledReason?: string
  error?: string
  onConfirm(): void
}) {
  const colors = useColors()
  const rows = materials?.map(({ source, attachment }, index) => {
    const label = attachmentName(attachment?.name || source.name || '') || (source.type === 'image' ? '图片' : '文件')
    const title = `${index + 1}. ${label}`
    return (
      <View key={index} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={2} style={{ ...type.sub, color: colors.ink }}>{title}</Text>
          <Text style={{ ...type.meta, color: attachment ? colors.ink2 : colors.attn }}>
            {attachment ? formatBytes(attachment.bytes) : '缺少内容，请重新选择'}
          </Text>
        </View>
        {!submitted && <TextButton title="重新选择" accessibilityLabel={`重新选择 ${title}`}
          disabled={busy} onPress={() => onReplace(index)} />}
      </View>
    )
  })
  if (submitted) {
    return (
      <Sheet visible={visible} onClose={onClose} title="编辑后重新发送">
        {error ? <InlineError text={error} /> : <Footnote>已回退，正在同步会话。同步完成后将发送修改内容。</Footnote>}
        <Text selectable>{value}</Text>
        {rows}
        <Button title={error ? '关闭并保留修改' : '取消发送并保留修改'} variant="secondary" onPress={onClose} />
      </Sheet>
    )
  }
  return (
    <Sheet visible={visible} onClose={onClose} dismissable={!busy}>
      {retryOnly ? <SheetHeading title="已回退，修改内容未送达" /> :
        <SheetHeading title="编辑后重新发送" detail="只回退对话，保留已修改的文件。" />}
      {!retryOnly && <Callout>
        {`会删掉从这条消息开始的 ${removed} 条对话记录，再发出修改后的内容。`}
      </Callout>}
      <Input
        variant="card"
        value={value}
        onChangeText={onChange}
        accessibilityLabel="修改后的消息"
        placeholder="修改后的消息"
        multiline
        selectTextOnFocus={false}
        editable={!busy}
      />
      {rows}
      {disabledReason ? <Footnote style={{ paddingTop: 0 }}>{disabledReason}</Footnote> : null}
      <InlineError text={error} />
      {onReview && <Button title="重新核对回退范围" variant="secondary" disabled={busy} onPress={onReview} />}
      <SheetButtons
        confirmLabel={retryOnly ? '发送修改内容' : '回退并重新发送'}
        busy={busy}
        disabled={disabled || (!value.trim() && !materials?.length) || materials?.some(slot => !slot.attachment)}
        onCancel={onClose}
        onConfirm={onConfirm}
      />
    </Sheet>
  )
}
