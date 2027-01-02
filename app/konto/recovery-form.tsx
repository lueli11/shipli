'use client';

import { useActionState } from 'react';
import { newRecoveryCodesAction, type SecondFactorState } from '../actions.ts';
import { CodeField } from '../code-field.tsx';
import { ErrorBox } from '../error-box.tsx';
import { useT } from '../lang.tsx';
import { RecoveryCodes } from '../second-factor-setup.tsx';
import { Submit } from '../submit.tsx';

export function RecoveryForm() {
  const t = useT();
  const [state, action] = useActionState<SecondFactorState, FormData>(newRecoveryCodesAction, {});
  if (state.codes) return <div className="mt-3"><RecoveryCodes codes={state.codes} next="/konto" /></div>;
  return (
    <form action={action} className="mt-3 flex flex-wrap items-end gap-3">
      <p className="w-full text-sm text-muted">{t('Die alten gelten danach nicht mehr.')}</p>
      <label className="field min-w-44 flex-1"><span>{t('Passwort')}</span><input name="password" type="password" autoComplete="current-password" required /></label>
      <CodeField />
      <Submit className="btn" busy={t('Wird erzeugt …')}>{t('Codes erzeugen')}</Submit>
      <div className="w-full"><ErrorBox error={state.error} /></div>
    </form>
  );
}
