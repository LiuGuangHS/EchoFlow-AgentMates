import { expect, test } from 'bun:test'
import React, { useLayoutEffect, useState } from 'react'
import StdinContext from '../components/StdinContext.js'
import { EventEmitter } from '../events/emitter.js'
import { InputEvent } from '../events/input-event.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../parse-keypress.js'
import { renderToScreen } from '../render-to-screen.js'
import useInput from './use-input.js'
import useStdin from './use-stdin.js'

test.each(['plain', 'memo'])('Enter uses the current terminal action as soon as the %s frame commits', kind => {
  const actions: string[] = []
  const events = new EventEmitter()
  function Prompt() {
    const [step, setStep] = useState('loading')
    useInput((_input, key, event) => {
      if (!key.return) return
      actions.push(step)
      event.stopImmediatePropagation()
    }, { isActive: step !== 'disabled' })
    useInput(() => actions.push('fallback'))
    useLayoutEffect(() => {
      if (step !== 'loading') {
        const [[enter]] = parseMultipleKeypresses(INITIAL_STATE, '\r')
        if (enter?.kind !== 'key') throw new Error('Expected Enter')
        events.emit('input', new InputEvent(enter))
      }
      if (step === 'loading') setStep('copy')
      if (step === 'copy') setStep('disabled')
      if (step === 'disabled') setStep('resume')
    }, [step])
    return null
  }

  const Frame = kind === 'memo' ? React.memo(Prompt) : Prompt
  function Terminal() {
    const stdin = useStdin()
    return <StdinContext.Provider value={{ ...stdin, internal_eventEmitter: events }}>
      <Frame />
    </StdinContext.Provider>
  }

  renderToScreen(<Terminal />, 80)
  expect(actions).toEqual(['copy', 'fallback', 'resume'])
  expect(events.listenerCount('input')).toBe(0)
})
