import type { KeybindingsSchemaType } from './schema.js'

export type KeybindingBlock = KeybindingsSchemaType['bindings'][number]
export type KeybindingContextName = KeybindingBlock['context']
export type KeybindingAction = NonNullable<KeybindingBlock['bindings'][string]>

export type ParsedKeystroke = {
  key: string
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
  super: boolean
}

export type Chord = ParsedKeystroke[]

export type ParsedBinding = {
  context: KeybindingContextName
  chord: Chord
  // An invalid override (undefined) shadows earlier bindings but lets input
  // through. An explicit unbind (null) consumes it.
  action: KeybindingAction | null | undefined
}

// Retain unknown names for conflict diagnostics, never for dispatch.
export type InvalidKeybindingAction = { invalidAction: string | undefined }

export type ValidatedKeybindingBlock = {
  context: KeybindingContextName
  bindings: Record<string, KeybindingAction | null | InvalidKeybindingAction>
}
