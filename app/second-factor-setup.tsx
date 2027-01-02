'use client';

import { useActionState } from 'react';
import { qrCode } from '../src/qr.ts';
import type { SecondFactorState } from './actions.ts';
import { CopyButton } from './copy-button.tsx';
import { ErrorBox } from './error-box.tsx';
import { useT } from './lang.tsx';
import { Submit } from './submit.tsx';

type Action = (prev: SecondFactorState, form: FormData) => Promise<SecondFactorState>;

/** Unter „Konto“ und beim Login, wenn er Pflicht ist. secret bleibt nach einem falschen Code dasselbe, sonst müsste man neu scannen. */
export function SecondFactorSetup({ secret, name, action, next, password }: { secret: string; name: string; action: Action; next: string; password?: boolean }) {
  const t = useT();
  const [state, submit] = useActionState<SecondFactorState, FormData>(action, { secret });
  if (state.codes) return <RecoveryCodes codes={state.codes} next={next} />;
  const key = state.secret ?? secret;
  const dots = qrCode(`otpauth://totp/Shipli:${name}?secret=${key}&issuer=Shipli`)
    .flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ''))).join('');
  return (
    <form action={submit} className="grid gap-4">
      <p className="text-sm">{t('Scanne den Code mit einer Authenticator-App (z. B. Aegis, 2FAS oder Google Authenticator) oder tippe den Schlüssel dort ein.')}</p>
      <svg viewBox="-4 -4 45 45" className="w-52 max-w-full justify-self-center rounded-xl" role="img" aria-label={t('QR-Code für die Authenticator-App')} shapeRendering="crispEdges">
        <path fill="#fff" d="M-4-4h45v45h-45z" />
        <path fill="#000" d={dots} />
      </svg>
      <div className="flex flex-wrap items-center gap-3">
        <code className="log min-w-0 flex-1 py-2">{key.match(/.{4}/g)!.join(' ')}</code>
        <CopyButton text={key} />
      </div>
      <input type="hidden" name="secret" value={key} />
      {password && <label className="field"><span>{t('Passwort')}</span><input name="password" type="password" autoComplete="current-password" required /></label>}
      <label className="field"><span>{t('Code aus der App (6 Ziffern)')}</span>
        <input name="code" required inputMode="numeric" autoComplete="one-time-code" pattern="\s*\d{3}\s*\d{3}\s*" title={t('6 Ziffern')} maxLength={12} />
      </label>
      <ErrorBox error={state.error} />
      <Submit className="btn-primary" busy={t('Wird geprüft …')}>{t('Einschalten')}</Submit>
    </form>
  );
}

export function RecoveryCodes({ codes, next }: { codes: string[]; next: string }) {
  const t = useT();
  return (
    <div className="grid gap-4">
      <p className="notice-warn" role="status">{t('Bewahre diese Wiederherstellungscodes sicher auf, nicht auf demselben Gerät. Shipli zeigt sie nur jetzt. Jeder ersetzt einmal den Code aus der App, wenn du sie nicht mehr hast.')}</p>
      <pre className="log">{codes.join('\n')}</pre>
      <div className="flex flex-wrap items-center gap-3">
        <CopyButton text={codes.join('\n')} />
        {/* kein <Link>: die Seite muss neu laden, ihr Stand ist noch der von vorher */}
        <a className="btn-primary btn-sm" href={next}>{t('Ich habe sie gespeichert')}</a>
      </div>
    </div>
  );
}
