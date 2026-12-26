import { listProjects } from '../../src/projects.ts';
import { folders, usage } from '../../src/metrics.ts';
import { requireUser } from '../session.ts';
import { PageHead } from '../page-head.tsx';
import { MetricsView } from '../monitoring/charts.tsx';
import { UsageBar, cores, gb } from '../usage-bar.tsx';
import { getT } from '../i18n.ts';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('Nutzung') };
}

export default async function Nutzung() {
  const t = await getT();
  const user = await requireUser();
  const [[u], projects, volumes] = await Promise.all([usage(user.id), listProjects(user.id), folders(user.id)]);
  const month = new Date().toLocaleDateString(t.locale, { month: 'long' });
  return (
    <main>
      <PageHead icon="usage" color="var(--t-usage)" title={t('Nutzung')} question={t('Wie viel brauchen deine Apps?')} />
      <section className="card rise grid gap-4 p-5 sm:grid-cols-2" style={{ ['--i' as string]: 1 }}>
        <UsageBar label={t('CPU (garantiert, kurz bis 4×)')} used={u.cpu} max={u.cpu_limit} format={cores} />
        <UsageBar label="RAM" used={u.memory} max={u.memory_limit} format={gb} />
        <UsageBar label={t('Speicher (Images und /tmp)')} used={u.storage} max={u.storage_limit} format={gb} />
        <UsageBar label={t('Projekte')} used={u.projects} max={u.max_projects} format={String} />
        <UsageBar label={t('Ordner und Datenbanken (zugeteilt)')} used={u.volume} max={u.volume_limit} format={gb} />
        {volumes.map((v) => <UsageBar key={v.project} label={t('Ordner von {0} (belegt)', v.project)} used={v.used} max={v.total} format={gb} />)}
        <UsageBar label={t('Bandbreite im {0}', month)} used={u.rx_month + u.tx_month} format={(v) => `${gb(v)} (↓ ${gb(u.rx_month)} ↑ ${gb(u.tx_month)})`} />
      </section>
      <div className="rise mt-6" style={{ ['--i' as string]: 2 }}>
        <MetricsView
          url="/api/metrics/usage"
          select={{ name: 'project', label: 'Projekt', options: [['all', 'Alle Projekte'], ...projects.map((p): [string, string] => [p.name, p.name])] }}
          cpuLabel={t(' der garantierten CPU')}
          diskTitle={t('Speicher')}
        />
      </div>
    </main>
  );
}
