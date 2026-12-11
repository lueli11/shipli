import { cookies, headers } from 'next/headers';
import { pickLang, translator, type Lang } from '../src/i18n.ts';

export const getLang = async (): Promise<Lang> => pickLang((await cookies()).get('lang')?.value, (await headers()).get('accept-language'));
/** Übersetzer für Server-Komponenten; Client-Komponenten nehmen useT aus lang.tsx. */
export const getT = async () => translator(await getLang());
