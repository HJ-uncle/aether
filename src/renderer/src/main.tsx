import '@fontsource-variable/inter/wght.css'
import './assets/app.css'
import './assets/visual-effects.css'
import './assets/motion.css'

const platform = navigator.platform.toLowerCase()
document.documentElement.dataset.platform = platform.includes('mac')
  ? 'darwin'
  : platform.startsWith('win')
    ? 'win32'
    : 'other'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { initI18n, loadMonacoNls } from './core/i18n'

// Seed <html lang> synchronously from preload's --aether-locale before any UI mounts.
const initialLocale = initI18n()

async function mountApplication(): Promise<void> {
  // Monaco evaluates NLS strings at module load time; load the active language pack first.
  await loadMonacoNls(initialLocale).catch(() => undefined)
  const [{ bootstrapRenderer }, { default: App }] = await Promise.all([
    import('./bootstrap'),
    import('./App')
  ])
  bootstrapRenderer()
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>
  )
}

void mountApplication()
