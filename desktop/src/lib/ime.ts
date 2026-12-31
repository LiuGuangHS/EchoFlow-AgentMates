import type { InputHTMLAttributes } from 'react'

type PickerInputHandlers = Pick<InputHTMLAttributes<HTMLInputElement>,
  'onCompositionStart' | 'onCompositionEnd' | 'onBlur' | 'onKeyDown'>

export function isImeComposing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229 ||
    (event.target instanceof HTMLElement && Boolean(event.target.dataset.imeComposing))
}

/** An implicit submit has no keyboard event. Check the fields of this form only. */
export function isFormComposing(form: HTMLFormElement | null) {
  return Boolean(form?.querySelector('[data-ime-composing]'))
}

/** Keep picker navigation and dismissal out of the IME's candidate list. */
export function pickerInputHandlers({
  onCompositionStart, onCompositionEnd, onBlur, onKeyDown,
}: PickerInputHandlers): PickerInputHandlers {
  return {
    onCompositionStart(event) {
      // Escape reaches the overlay's capture listener before the input.
      event.currentTarget.dataset.imeComposing = 'true'
      onCompositionStart?.(event)
    },
    onCompositionEnd(event) {
      delete event.currentTarget.dataset.imeComposing
      onCompositionEnd?.(event)
    },
    onBlur(event) {
      delete event.currentTarget.dataset.imeComposing
      onBlur?.(event)
    },
    onKeyDown(event) {
      if (isImeComposing(event.nativeEvent)) {
        if (['Escape', 'Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) event.stopPropagation()
        return
      }
      onKeyDown?.(event)
    },
  }
}
