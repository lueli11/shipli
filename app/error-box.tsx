'use client';

import { useT } from './lang.tsx';

export function ErrorBox({ error }: { error?: string | string[] }) {
  const t = useT();
  return error ? <p className="notice-bad mb-4" role="alert">{t(String(error))}</p> : null;
}
