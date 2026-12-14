import { createRoot } from 'react-dom/client'
import './theme/tokens.css'
import { systemClock } from './api/clock'
import { StandInApi } from './api/standin/StandInApi'
import { ApiProvider } from './app/ApiContext'
import { AppFrame } from './app/AppFrame'
import { applyPreferences, loadPreferences } from './app/preferences'

const root = document.getElementById('root')
if (!root) throw new Error('The page has no #root element')

const dark = window.matchMedia('(prefers-color-scheme: dark)')
applyPreferences(loadPreferences(window.localStorage), document.documentElement, dark.matches)
dark.addEventListener('change', () => {
  const p = loadPreferences(window.localStorage)
  if (p.theme === 'system') applyPreferences(p, document.documentElement, dark.matches)
})

void StandInApi.create({ clock: systemClock }).then((api) => {
  createRoot(root).render(
    <ApiProvider api={api}>
      <AppFrame />
    </ApiProvider>,
  )
}).catch((error: unknown) => {
  console.error(error)
  root.textContent = 'NamBox could not start. It needs a secure page (https or localhost). Reload to try again.'
})
