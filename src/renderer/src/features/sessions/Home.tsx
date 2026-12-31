import { type JSX } from 'react'
import type { useSessionController } from './runtime'
import { Composer } from '../composer/Composer'
import { useT } from '@renderer/core/i18n'
import './home.css'

export function Home({ controller }: { controller: ReturnType<typeof useSessionController> }): JSX.Element {
  const t = useT()
  return <div className="work-page work-home">
    <div className="work-page__inner work-home__inner">
      <header className="work-home__heading">
        <h1>{t('sessions.home.title')}</h1>
        <p>{t('sessions.home.subtitle')}</p>
      </header>
      <section className="work-home__start" aria-label={t('sessions.home.startAria')}>
        <div><Composer controller={controller} home /></div>
      </section>
    </div>
  </div>
}
