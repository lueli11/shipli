import { notFound } from 'next/navigation';
import { clusterProblems } from '../../../src/cluster-alarm.ts';
import { nodeInfos } from '../../../src/metrics.ts';
import { requireUser } from '../../session.ts';
import { PageHead } from '../../page-head.tsx';
import { MetricsView } from '../../monitoring/charts.tsx';
import { getT } from '../../i18n.ts';
import { TestAlarm } from './test-alarm.tsx';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('Monitoring') };
}

export default async function Monitoring() {
  const t = await getT();
  const user = await requireUser();
  if (!user.is_admin) notFound();
  const [nodes, problems] = await Promise.all([
    // die Diagramme und Probleme unten kommen aus der Datenbank und gehen auch ohne Cluster
    nodeInfos().catch((err) => void console.error('Nodes nicht lesbar', err)),
    clusterProblems(),
  ]);
  return (
    <main>
      <PageHead icon="monitor" color="var(--t-monitor)" title="Monitoring" question={nodes ? t('{0} von {1} Nodes bereit', nodes.filter((n) => n.ready).length, nodes.length) : t('Der Cluster antwortet nicht')} />
      {!nodes && <p className="notice-bad mb-6" role="alert">{t('Die Kubernetes-API ist gerade nicht erreichbar, darum fehlen hier die Nodes. Fällt ein Node aus, dauert das meist weniger als eine Minute.')}</p>}
      {nodes && <ul className="mb-6 grid gap-3 sm:grid-cols-3">
        {nodes.map((n, i) => (
          <li key={n.name} className="card rise p-4" style={{ ['--i' as string]: i + 1 }}>
            <div className="flex items-center gap-2">
              <span className="font-display text-lg font-extrabold">{n.name}</span>
              <span className={`ml-auto inline-flex items-center gap-2 text-sm font-semibold ${n.ready ? 'text-ok' : 'text-bad'}`}>
                <span className={`dot ${n.ready ? '' : 'dot-still'}`} aria-hidden="true" />{n.ready ? t('bereit') : t('nicht bereit')}
              </span>
            </div>
            <p className="mt-1 text-sm">{n.cpus} CPU · {n.memoryGB} GB RAM</p>
            <p className="text-sm text-muted">{n.os}, Kernel {n.kernel} ({n.arch})</p>
            <p className="text-sm text-muted">{n.kubelet}</p>
          </li>
        ))}
      </ul>}
      <section id="alarme" className="card mb-6 grid gap-3 p-4">
        <h2 className="label">{t('Alarme')}</h2>
        {problems.length ? <ul className="grid gap-1 text-sm">{problems.map((p) => <li key={p}>{t(p)}</li>)}</ul> : <p className="text-sm">{t('Keine offenen Probleme.')}</p>}
        <p className="text-sm text-muted">{t('Shipli prüft jede Minute Platten, Nodes, Volumes, Datenbanken und Zertifikate. Meldungen gehen per Mail an alle Admins und an SHIPLI_ALERT_URL, soweit eingerichtet.')}</p>
        <TestAlarm />
      </section>
      <MetricsView
        url="/api/metrics/nodes"
        select={{ name: 'node', label: 'Node', options: [['all', 'Alle Nodes'], ...(nodes ?? []).map((n): [string, string] => [n.name, n.name])] }}
      />
    </main>
  );
}
