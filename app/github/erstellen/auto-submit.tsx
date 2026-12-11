'use client';

import { useEffect, useRef } from 'react';
import { useT } from '../../lang.tsx';

// GitHub will das Manifest als POST-Formular; ohne JavaScript bleibt der Knopf
export function AutoSubmit({ action, manifest }: { action: string; manifest: string }) {
  const t = useT();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.submit(), []);
  return (
    <form ref={form} method="post" action={action} className="mt-6">
      <input type="hidden" name="manifest" value={manifest} />
      <button className="btn-primary">{t('Weiter zu GitHub')}</button>
    </form>
  );
}
