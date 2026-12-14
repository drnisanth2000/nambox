import { createRoot } from 'react-dom/client'
import './theme/tokens.css'
import { systemClock } from './api/clock'
import { StandInApi } from './api/standin/StandInApi'
import { ApiProvider } from './app/ApiContext'
import { AppFrame } from './app/AppFrame'
import { applyPreferences, browserStorage, loadPreferences } from './app/preferences'

const root = document.getElementById('root')
if (!root) throw new Error('The page has no #root element')

// Apply the saved look before the first paint. AppFrame owns it from then on,
// including following the OS light or dark switch.
const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
applyPreferences(loadPreferences(browserStorage()), document.documentElement, prefersDark)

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
