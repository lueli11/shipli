import { Bricolage_Grotesque, Instrument_Sans } from 'next/font/google';

// next/font lädt die Schriften beim Build, zur Laufzeit geht keine Anfrage an Google
const display = Bricolage_Grotesque({ subsets: ['latin'], variable: '--font-display-face', weight: ['500', '700', '800'] });
const body = Instrument_Sans({ subsets: ['latin'], variable: '--font-body' });

export const fonts = `${display.variable} ${body.variable}`;
