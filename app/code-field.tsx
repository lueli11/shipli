'use client';

import { useT } from './lang.tsx';

/** Ein Feld für beides: Code aus der App oder Wiederherstellungscode. */
export function CodeField({ autoFocus }: { autoFocus?: boolean }) {
  const t = useT();
  return (
    <label className="field min-w-44 flex-1"><span>{t('Code aus der App oder Wiederherstellungscode')}</span>
      <input name="code" required autoComplete="one-time-code" autoCapitalize="none" spellCheck={false} maxLength={40} autoFocus={autoFocus} />
    </label>
  );
}
