import type { Locale as PlatformLocale } from '@openlup/platform/communications/contracts';
import { hasBrief } from './brief.ts';

const locales = ['en', 'pl'] as const;

/** Application-owned language registry; the current platform supports en and pl. A store from a brief has English only. */
export const market = {
  locales: hasBrief ? ['en'] as unknown as typeof locales : locales,
  defaultLocale: 'en',
} as const satisfies { locales: readonly PlatformLocale[]; defaultLocale: PlatformLocale };
