import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { fontScalePx, translate, type FontScaleId, type Locale, type MessageKey } from './i18nDict';

export type { Locale, MessageKey, FontScaleId } from './i18nDict';
export { SUPPORTED_LOCALES, FONT_SCALE_OPTIONS, fontScalePx, translate } from './i18nDict';

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  fontScale: FontScaleId;
  rootFontPx: number;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'en',
  setLocale: () => {},
  fontScale: 'md',
  rootFontPx: fontScalePx('md'),
  t: (key, params) => translate('en', key, params),
});

export function I18nProvider({
  locale,
  onChangeLocale,
  fontScale = 'md',
  children,
}: {
  locale: Locale;
  onChangeLocale: (locale: Locale) => void;
  fontScale?: FontScaleId;
  children: ReactNode;
}) {
  const t = useCallback(
    (key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params),
    [locale],
  );
  const rootFontPx = fontScalePx(fontScale);
  const value = useMemo(
    () => ({ locale, setLocale: onChangeLocale, fontScale, rootFontPx, t }),
    [locale, onChangeLocale, fontScale, rootFontPx, t],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return useContext(I18nContext);
}
