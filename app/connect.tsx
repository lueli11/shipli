'use client';

import { CopyButton } from './copy-button.tsx';
import { useT } from './lang.tsx';

/** Fertige Befehle für Claude Code und Codex, Angaben für claude.ai; /konto füllt sie direkt nach dem Erzeugen mit dem echten Token. */
export function Connect({ url, token }: { url: string; token: string }) {
  const t = useT();
  const endpoint = `${url}/api/mcp`;
  const blocks = [
    {
      title: 'Claude Code',
      note: 'Speichert den Token in ~/.claude.json.',
      code: `claude mcp add --transport http --scope user shipli ${endpoint} --header "Authorization: Bearer ${token}"`,
    },
    {
      title: 'Codex',
      note: 'Codex liest den Token aus der Umgebungsvariable SHIPLI_TOKEN.',
      code: `echo 'export SHIPLI_TOKEN=${token}' >> ~/.bashrc && export SHIPLI_TOKEN=${token}\ncodex mcp add shipli --url ${endpoint} --bearer-token-env-var SHIPLI_TOKEN`,
    },
    {
      title: 'Codex, von Hand in ~/.codex/config.toml',
      note: 'Gleich wie der Befehl oben; SHIPLI_TOKEN muss trotzdem gesetzt sein.',
      code: `[mcp_servers.shipli]\nurl = "${endpoint}"\nbearer_token_env_var = "SHIPLI_TOKEN"`,
    },
    {
      title: 'claude.ai und Claude-App: Adresse',
      note: 'In claude.ai unter Customize → Connectors auf „Add“, dann „Add custom connector“, und diese Adresse einfügen.',
      code: endpoint,
    },
    {
      title: 'claude.ai und Claude-App: Token',
      note: 'Als Anmeldung „API key“ wählen, den Token einfügen und bei „Send as“ „Authorization: Bearer“ nehmen. Gibt es „API key“ nicht: „No sign-in“ und unter „Request headers“ den Header „authorization“ mit „Bearer“, Leerzeichen und Token. Nimm dafür einen Token „nur lesen“: Er liegt dann bei Anthropic, und Logs sind fremder Text, der Claude beeinflussen kann.',
      code: token,
    },
  ];
  return (
    <div className="grid gap-4">
      {blocks.map((b) => (
        <div key={b.title}>
          <div className="mb-2 flex items-center justify-between gap-3">
            <h3 className="font-semibold">{t(b.title)}</h3>
            <CopyButton text={b.code} />
          </div>
          <pre className="log">{b.code}</pre>
          <p className="mt-1.5 text-sm text-muted">{t(b.note)}</p>
        </div>
      ))}
    </div>
  );
}
