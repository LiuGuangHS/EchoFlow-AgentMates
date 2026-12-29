import 'react/compiler-runtime'
import type { ReactNode, Ref } from 'react'
import type { DOMElement as InkElement } from './dom.js'
import type { EventHandlerProps } from './events/event-handlers.js'
import type { Styles, TextStyles } from './styles.js'

// The precompiled components use React 19's memo cache. A slot can hold any
// intermediate value, including the sentinel used before the first render.
declare module 'react/compiler-runtime' {
  export function c(size: number): unknown[]
}

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'ink-box': EventHandlerProps & {
        ref?: Ref<InkElement>
        children?: ReactNode
        style?: Styles
        autoFocus?: boolean
        tabIndex?: number
        stickyScroll?: boolean
      }
      'ink-text': { children?: ReactNode; style?: Styles; textStyles?: TextStyles }
      'ink-link': { children?: ReactNode; href: string }
      'ink-raw-ansi': { rawText: string; rawWidth: number; rawHeight: number }
    }
  }
}
