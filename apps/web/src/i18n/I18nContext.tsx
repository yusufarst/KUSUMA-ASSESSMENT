import React, { createContext, useContext } from 'react';
import { DICTIONARY, type AppDictionary } from '@/i18n/dictionary';
import type { LocaleCode } from '@/types/domain';

interface I18nContextValue {
  locale: LocaleCode;
  t: AppDictionary;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const value: I18nContextValue = { locale: 'id', t: DICTIONARY.id };

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within I18nProvider');
  }
  return ctx;
}
