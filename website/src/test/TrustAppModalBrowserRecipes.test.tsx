/**
 * `permissions.browserRecipes` at the trust gate and on the app's page.
 *
 * The trust gate shows every recipe as it will run, in words: name and when it
 * runs, site, and each step as a sentence with its selector set apart, because the
 * owner approves what was shown. On the app's page a recipe
 * an update added or changed is held back and offered with the other staged grants.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'

vi.mock('../i18n/t', () => ({
  i18nT: (key: string, vars?: Record<string, unknown>) =>
    vars && Object.keys(vars).length ? `${key} ${Object.values(vars).join(' ')}` : key,
}))

import TrustAppModal, { type TrustAppTarget } from '../components/appstore/TrustAppModal'
import { trustGrants } from '../components/appstore/trustGrants'
import { recipeLine, recipeLines } from '../components/appstore/browserRecipes'
import { stagedGrantsOf } from '../pages/appDetailPageStagedGrants'
import { BrowserRecipesBox, StagedBrowserRecipes } from '../pages/AppDetailGrantBoxes'
import type { AppInfo } from '../pages/appDetailPageTypes'

const K = 'components.appstore.trustAppModal'
const SITE = 'https://www.youtube.com/watch'
const PLAY = { name: 'play', site: SITE, steps: [{ waitFor: 'button.play', timeout: 5 }, { click: 'button.play' }] }
const SKIP = { name: 'skip_ad', site: SITE, watch: true, steps: [{ click: '.skip' }] }
/** The grant entry the gateway stores for SKIP (`browser_recipes.recipe_entry`). */
const SKIP_ENTRY = JSON.stringify({ name: 'skip_ad', site: SITE, steps: [{ click: '.skip' }], watch: true })

const BASE: TrustAppTarget = {
  name: 'tunes',
  displayName: 'Tunes',
  origin: 'registry',
  trustRepository: 'https://git.example.test/org/tunes',
  retryInstalls: true,
}

function renderModal(app: TrustAppTarget) {
  render(
    <TrustAppModal app={app} pending={false} failed={false} granted={false} onCancel={() => {}} onConfirm={() => {}} />,
  )
  return within(screen.getByRole('dialog'))
}

const L = 'components.appstore.browserRecipeList'

/** Each step of a rendered recipe: its sentence, and the selector it names. */
function steps(el: HTMLElement) {
  return within(el).getAllByTestId('browser-recipe-step').map(li => ({
    text: li.textContent,
    selector: within(li).getByTestId('browser-recipe-selector').textContent,
  }))
}

describe('a recipe as data', () => {
  it('reads every step with its selector and wait', () => {
    expect(recipeLine(PLAY)).toEqual({
      name: 'play',
      site: SITE,
      watch: false,
      steps: [{ kind: 'wait', selector: 'button.play', timeout: 5 }, { kind: 'click', selector: 'button.play' }],
    })
  })

  it('reads a stored grant entry the same as the manifest recipe', () => {
    expect(recipeLine(SKIP_ENTRY)).toEqual(recipeLine(SKIP))
  })

  it('drops anything that is not a recipe', () => {
    expect(recipeLines([PLAY, { name: 'x', site: SITE, steps: [{ evaluate: 'alert(1)' }] }, 'not json', null])).toHaveLength(1)
    expect(recipeLines('nope')).toEqual([])
  })
})

describe('browser recipes at the trust gate', () => {
  it('lists every recipe in words, with its note', () => {
    const dialog = renderModal({ ...BASE, ...trustGrants({ browserRecipes: [PLAY, SKIP] }) })
    const el = dialog.getByTestId('trust-browser-recipes')
    const box = within(el)
    expect(box.getByText(`${K}.browser_recipes_heading`)).toBeTruthy()
    expect(box.getByText('play')).toBeTruthy()
    expect(box.getByText(`· ${L}.runs_when_asked`)).toBeTruthy()
    expect(box.getByText('skip_ad')).toBeTruthy()
    expect(box.getByText(`· ${L}.runs_by_itself`)).toBeTruthy()
    expect(box.getAllByText(`${L}.on_site ${SITE}`)).toHaveLength(2)
    expect(steps(el)).toEqual([
      { text: 'Wait up to 5\u00A0seconds for the element matching button.play', selector: 'button.play' },
      { text: 'Click the element matching button.play', selector: 'button.play' },
      { text: 'Click the element matching .skip', selector: '.skip' },
    ])
    expect(box.getAllByTestId('browser-recipe-selector')[0].className).toContain('text-muted')
    expect(el.textContent).not.toMatch(/[{}]/)
    expect(box.getByText(`${K}.browser_recipes_note`)).toBeTruthy()
  })

  it('shows no box for an app that declares none', () => {
    const dialog = renderModal({ ...BASE, ...trustGrants({}) })
    expect(dialog.queryByTestId('trust-browser-recipes')).toBeNull()
  })
})

describe('browser recipes on the app page', () => {
  it('marks a held-back recipe in the permissions card', () => {
    render(<BrowserRecipesBox grant={{ approved: [JSON.stringify(PLAY)], staged: [SKIP_ENTRY] }} />)
    expect(screen.getByTestId('browser-recipe-skip_ad').textContent).toContain('pages.appDetailPage.grant_not_approved')
    expect(screen.getByTestId('browser-recipe-play').textContent).not.toContain('pages.appDetailPage.grant_not_approved')
    expect(steps(screen.getByTestId('browser-recipe-skip_ad'))).toEqual([{ text: 'Click the element matching .skip', selector: '.skip' }])
    expect(screen.getByTestId('browser-recipes').textContent).not.toMatch(/[{}]/)
  })

  it('shows a held-back recipe in the approval notice in the same words', () => {
    render(<StagedBrowserRecipes label="label" entries={[SKIP_ENTRY]} />)
    const el = screen.getByTestId('staged-browser-recipes')
    expect(within(el).getByText('skip_ad')).toBeTruthy()
    expect(within(el).getByText(`· ${L}.runs_by_itself`)).toBeTruthy()
    expect(steps(el)).toEqual([{ text: 'Click the element matching .skip', selector: '.skip' }])
    expect(el.textContent).not.toMatch(/[{}]/)
  })

  it('still shows a held-back entry that does not read as a recipe, since approving sends it', () => {
    render(<StagedBrowserRecipes label="label" entries={['not json']} />)
    expect(screen.getByTestId('staged-browser-recipes').textContent).toBe('not json')
  })

  it('offers a held-back recipe for approval, and it is not a first Kiro approval', () => {
    const app = {
      name: 'tunes',
      browserRecipesGrant: { approved: [], staged: [SKIP_ENTRY] },
      kiroOperationsGrant: { approved: [], staged: ['GetWidget'] },
    } as unknown as AppInfo
    const staged = stagedGrantsOf(app)
    expect(staged.stagedBrowserRecipes).toEqual([SKIP_ENTRY])
    expect(staged.hasStagedGrants).toBe(true)
    expect(staged.firstKiroApproval).toBe(false)
  })

  it('renders nothing when the app declares none', () => {
    const { container } = render(<BrowserRecipesBox grant={undefined} />)
    expect(container.innerHTML).toBe('')
  })
})
