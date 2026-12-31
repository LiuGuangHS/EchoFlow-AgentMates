import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const html = readFileSync(join(__dirname, 'index.html'), 'utf-8')

describe('desktop index startup diagnostics', () => {
  it('installs a non-module startup watchdog before the app module loads', () => {
    const watchdogIndex = html.indexOf('__AGENTMATES_SHOW_STARTUP_ERROR__')
    const moduleIndex = html.indexOf('type="module"')

    expect(watchdogIndex).toBeGreaterThan(0)
    expect(moduleIndex).toBeGreaterThan(watchdogIndex)
    expect(html).toContain('__AGENTMATES_BOOTSTRAPPED__')
    expect(html).toContain('Desktop startup failed')
  })

  it('diagnoses module resource failures and boot timeouts outside React', () => {
    expect(html).toContain('Startup resource failed to load:')
    expect(html).toContain('Desktop app did not finish bootstrapping within')
  })

  it('keeps the original module error visible after the watchdog deadline', () => {
    const scripts = new DOMParser().parseFromString(html, 'text/html').scripts
    const watchdog = Array.from(scripts).find(script => script.textContent?.includes('__AGENTMATES_SHOW_STARTUP_ERROR__'))
    const page = document.implementation.createHTMLDocument()
    page.body.innerHTML = '<div id="root"></div>'
    const timers: Array<() => void> = []
    const view = Object.assign(new EventTarget(), {
      location: window.location,
      setTimeout: (callback: () => void) => timers.push(callback),
    })
    new Function('window', 'document', watchdog!.textContent!)(view, page)
    view.dispatchEvent(new ErrorEvent('error', { message: 'Uncaught TypeError: d is not a function' }))
    expect(timers).toHaveLength(1)
    timers[0]!()
    expect(page.querySelector('pre')?.textContent).toContain('Uncaught TypeError: d is not a function')
  })

  it('allows sidecar icons and recorded audio without widening the default policy', () => {
    const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1] ?? ''
    const directives = new Map(csp.split(';').map(part => part.trim()).filter(Boolean).map((part) => {
      const [name, ...sources] = part.split(/\s+/)
      return [name, sources] as const
    }))

    // File opener icons are served by the loopback sidecar on a dynamic port.
    expect(directives.get('img-src')).toEqual(expect.arrayContaining([
      'http://127.0.0.1:*', 'http://localhost:*',
    ]))
    // Without media-src, <audio src="blob:..."> falls back to default-src 'self' and is blocked.
    expect(directives.get('media-src')).toEqual(["'self'", 'blob:'])
    // Only media playback was opened up: the restrictive directives stay as they were.
    expect(directives.get('default-src')).toEqual(["'self'"])
    expect(directives.get('object-src')).toEqual(["'none'"])
    expect(directives.get('worker-src')).toEqual(["'self'", 'blob:'])
  })
})
