import { useRef } from 'react'
import { Button, type ButtonProps } from './Button'

type FilePickerButtonProps = Pick<ButtonProps, 'disabled' | 'size' | 'children' | 'aria-describedby'> & {
  label: string
  accept: string
  onPick: (file: File) => void
}

export function FilePickerButton({ label, accept, onPick, disabled, children, ...button }: FilePickerButtonProps) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button {...button} variant="secondary" disabled={disabled} onClick={() => input.current?.click()}>
        {children ?? label}
      </Button>
      <input
        ref={input}
        type="file"
        hidden
        tabIndex={-1}
        accept={accept}
        disabled={disabled}
        aria-label={label}
        onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file && !event.currentTarget.matches(':disabled')) onPick(file)
        }}
      />
    </>
  )
}
