import { createRoot } from 'react-dom/client'
import './theme/tokens.css'
import './styles/responsive.css'
import { systemClock } from './api/clock'
import type { NamBoxApi } from './api/contract'
import { HttpApi } from './api/http/HttpApi'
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

// Build setting picks the server API (`VITE_API=http`) vs the in-browser stand-in (default).
const apiPromise: Promise<NamBoxApi> =
  import.meta.env.VITE_API === 'http'
    ? Promise.resolve(new HttpApi({
        onUnauthorized: () => window.dispatchEvent(new CustomEvent('nambox:unauthorized')),
      }))
    : StandInApi.create({ clock: systemClock })

void apiPromise.then((api) => {
  createRoot(root).render(
    <ApiProvider api={api}>
      <AppFrame requireAuth={import.meta.env.VITE_API === 'http'} />
    </ApiProvider>,
  )
}).catch((error: unknown) => {
  console.error(error)
  root.textContent = 'NamBox could not start. It needs a secure page (https or localhost). Reload to try again.'
})
