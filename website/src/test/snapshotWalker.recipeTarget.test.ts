/**
 * The walker's `recipeTarget` method (`src/kiro_crew/browser_harness/snapshot_walker.js`),
 * which finds an app browser recipe's element (`browser_harness/recipes.py`): the first
 * match, only when shown, never a password box, and only when the click point would
 * land on it rather than on something drawn over it.
 */
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setHtml } from './domFixture'
import { readSource } from './readSource'

const HARNESS_DIR = join(__dirname, '../../../src/kiro_crew/browser_harness')

function walkerSource(): string {
  const lines = readSource(join(HARNESS_DIR, 'snapshot_walker.js')).split('\n')
  while (lines.length && (!lines[0].trim() || lines[0].trimStart().startsWith('//'))) lines.shift()
  return lines.join('\n').trim()
}

interface Walker {
  recipeTarget: (selector: string) => { ok: boolean; code?: string; x?: number; y?: number }
  recipeArm: Walker['recipeTarget']
  recipeDisarm: () => { hit: boolean; blocked: boolean }
}

const walker = (): Walker => new Function(`return (${walkerSource()})`)() as Walker

const realElementRect = Element.prototype.getBoundingClientRect
const realComputedStyle = window.getComputedStyle.bind(window)
/** What `elementFromPoint` answers: by default the element under test itself. */
let drawnOnTop: (() => Element | null) | null = null

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  vi.stubGlobal('__kcRG', undefined)
  vi.stubGlobal('__kcRA', null)
  vi.spyOn(window, 'addEventListener')
  Element.prototype.getBoundingClientRect = function () {
    return { x: 10, y: 10, left: 10, top: 10, width: 100, height: 20, right: 110, bottom: 30, toJSON: () => ({}) } as DOMRect
  }
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => new Proxy(realComputedStyle(el), {
    get(style, key) {
      const value = Reflect.get(style, key)
      if (key === 'visibility') return value || 'visible'
      if (key === 'display' && (el as HTMLElement).id === 'hidden') return 'none'
      return value
    },
  }))
  drawnOnTop = null
  ;(document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = () =>
    drawnOnTop ? drawnOnTop() : document.querySelector('.skip span') || document.querySelector('.skip')
})

afterEach(() => {
  for (const [type, listener, options] of vi.mocked(window.addEventListener).mock.calls) {
    window.removeEventListener(type, listener, options)
  }
  Element.prototype.getBoundingClientRect = realElementRect
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('recipeTarget', () => {
  it('answers the centre of a shown element, a click on its own child included', () => {
    setHtml(document.body, '<button class="skip"><span>Skip</span></button>')
    expect(walker().recipeTarget('.skip')).toEqual({ ok: true, x: 60, y: 20 })
  })

  it('refuses an element something else is drawn over', () => {
    setHtml(document.body, '<button class="skip">Skip</button><div class="modal">Sign in</div>')
    drawnOnTop = () => document.querySelector('.modal')
    expect(walker().recipeTarget('.skip')).toEqual({ ok: false, code: 'covered' })
  })

  it('names a missing, hidden or password element', () => {
    setHtml(document.body, '<button id="hidden" class="skip">Skip</button><input type="password" class="pw">')
    expect(walker().recipeTarget('.none').code).toBe('not_found')
    expect(walker().recipeTarget('.skip').code).toBe('hidden')
    expect(walker().recipeTarget('.pw').code).toBe('password_field')
  })

  it('refuses a selector the page cannot parse', () => {
    setHtml(document.body, '<button class="skip">Skip</button>')
    expect(walker().recipeTarget('[[').code).toBe('bad_selector')
  })
})

describe('recipe click guard', () => {
  it.each(['iframe', 'frame', 'object', 'embed'])('refuses a %s hit inside a container or as the target', (tag) => {
    setHtml(document.body, '<div class="skip"></div>')
    const embedded = document.createElement(tag)
    document.querySelector('.skip')!.append(embedded)
    drawnOnTop = () => embedded
    for (const selector of ['.skip', tag]) {
      expect(walker().recipeTarget(selector)).toEqual({ ok: false, code: 'covered' })
      expect(walker().recipeArm(selector)).toEqual({ ok: false, code: 'covered' })
    }
  })

  it.each(['iframe', 'frame', 'object', 'embed', 'span'])('checks the deepest open-shadow hit: %s', (tag) => {
    setHtml(document.body, '<div class="skip"><outer-host></outer-host></div>')
    const host = document.querySelector('outer-host')!
    const outer = host.attachShadow({ mode: 'open' })
    const innerHost = document.createElement('inner-host')
    outer.append(innerHost)
    const inner = innerHost.attachShadow({ mode: 'open' })
    const hit = document.createElement(tag)
    inner.append(hit)
    Object.defineProperty(outer, 'elementFromPoint', { value: vi.fn(() => innerHost) })
    Object.defineProperty(inner, 'elementFromPoint', { value: vi.fn(() => hit) })
    drawnOnTop = () => host
    const expected = tag === 'span' ? { ok: true, x: 60, y: 20 } : { ok: false, code: 'covered' }
    expect(walker().recipeTarget('.skip')).toEqual(expected)
    expect(walker().recipeArm('.skip')).toEqual(expected)
    expect(outer.elementFromPoint).toHaveBeenCalledWith(60, 20)
    expect(inner.elementFromPoint).toHaveBeenCalledWith(60, 20)
  })

  it.each(['missing', 'null', 'host'])('handles an open-root hit test returning %s', (result) => {
    setHtml(document.body, '<div class="skip"><open-host></open-host></div>')
    const host = document.querySelector('open-host')!
    const root = host.attachShadow({ mode: 'open' })
    Object.defineProperty(root, 'elementFromPoint', {
      value: result === 'missing' ? undefined : () => result === 'host' ? host : null,
    })
    drawnOnTop = () => host
    const expected = result === 'host' ? { ok: true, x: 60, y: 20 } : { ok: false, code: 'covered' }
    expect(walker().recipeTarget('.skip')).toEqual(expected)
    expect(walker().recipeArm('.skip')).toEqual(expected)
  })

  it.each([false, true])('refuses an opaque custom-element descendant (closed root: %s)', (closed) => {
    setHtml(document.body, '<div class="skip"><opaque-host></opaque-host></div>')
    const host = document.querySelector('opaque-host')!
    if (closed) host.attachShadow({ mode: 'closed' }).append(document.createElement('iframe'))
    drawnOnTop = () => host
    expect(host.shadowRoot).toBeNull()
    expect(walker().recipeTarget('.skip')).toEqual({ ok: false, code: 'covered' })
    expect(walker().recipeArm('.skip')).toEqual({ ok: false, code: 'covered' })
    expect(walker().recipeTarget('opaque-host')).toEqual({ ok: true, x: 60, y: 20 })
  })

  it('does not confirm a page-generated click on the armed element', () => {
    setHtml(document.body, '<button class="skip">Skip</button>')
    walker().recipeArm('.skip')
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    expect(click.isTrusted).toBeFalsy()
    document.querySelector('.skip')!.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(false)
    expect(walker().recipeDisarm()).toEqual({ hit: false, blocked: false })
  })

  it.each(['iframe', 'frame', 'object', 'embed', 'span', 'opaque-host'])('guards a composed click arriving after arming: %s', (tag) => {
    setHtml(document.body, '<div class="skip"></div>')
    walker().recipeArm('.skip')
    const host = document.createElement('open-host')
    document.querySelector('.skip')!.append(host)
    const root = host.attachShadow({ mode: 'open' })
    const target = document.createElement(tag)
    root.append(target)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true })
    Object.defineProperty(click, 'isTrusted', { value: true })
    // The window sees the host as event.target; the composed path keeps the leaf.
    Object.defineProperty(click, 'target', { value: host })
    Object.defineProperty(click, 'composedPath', {
      value: () => [target, root, host, document.querySelector('.skip'), document.body, document.documentElement, document, window],
    })
    const received = vi.fn()
    target.addEventListener('click', received)
    target.dispatchEvent(click)
    const allowed = tag === 'span'
    expect(click.defaultPrevented).toBe(!allowed)
    expect(received).toHaveBeenCalledTimes(allowed ? 1 : 0)
    expect(walker().recipeDisarm()).toEqual({ hit: allowed, blocked: !allowed })
  })

  it.each(['.skip', '.skip span'])('accepts a trusted click on the armed element or its child: %s', (selector) => {
    setHtml(document.body, '<button class="skip"><span>Skip</span></button>')
    expect(walker().recipeArm('.skip')).toEqual({ ok: true, x: 60, y: 20 })
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click, 'isTrusted', { value: true })
    document.querySelector(selector)!.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(false)
    expect(walker().recipeDisarm()).toEqual({ hit: true, blocked: false })
    expect(walker().recipeDisarm()).toEqual({ hit: false, blocked: false })
  })

  it.each(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])('blocks a %s on a different element', (type) => {
    setHtml(document.body, '<button class="skip">Skip</button><button class="other">Other</button>')
    walker().recipeArm('.skip')
    const other = document.querySelector('.other')!
    const received = vi.fn()
    other.addEventListener(type, received)
    const event = new MouseEvent(type, { bubbles: true, cancelable: true })
    other.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(received).not.toHaveBeenCalled()
    expect(walker().recipeDisarm()).toEqual({ hit: false, blocked: true })
  })

  it('reports no hit when the document receives no click', () => {
    setHtml(document.body, '<button class="skip">Skip</button>')
    walker().recipeArm('.skip')
    expect(walker().recipeDisarm()).toEqual({ hit: false, blocked: false })
  })

  it('expires the guard without claiming a late click succeeded', () => {
    setHtml(document.body, '<button class="skip">Skip</button>')
    walker().recipeArm('.skip')
    vi.advanceTimersByTime(3001)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click, 'isTrusted', { value: true })
    document.querySelector('.skip')!.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(false)
    expect(walker().recipeDisarm()).toEqual({ hit: false, blocked: false })
  })

  it('installs the listeners only once and clears an arm when the next selector fails', () => {
    setHtml(document.body, '<button class="skip">Skip</button>')
    walker().recipeArm('.skip')
    const calls = vi.mocked(window.addEventListener).mock.calls.length
    walker().recipeArm('.skip')
    expect(window.addEventListener).toHaveBeenCalledTimes(calls)
    expect(walker().recipeArm('.missing').code).toBe('not_found')
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    document.body.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(false)
    expect(walker().recipeDisarm()).toEqual({ hit: false, blocked: false })
  })
})
