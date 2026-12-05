import React, { createContext, useContext, useEffect, useMemo } from 'react';
import type { ThemePreference } from '@/types/domain';

/**
 * Nordic Navy - Pure White Edition is the only supported presentation (light only).
 * The provider is kept as a pass-through so existing imports and tests keep compiling;
 * there is no dark or system mode and no persisted preference.
 */
interface ThemeContextValue {
  preference: 'light';
  resolvedTheme: 'light';
  setPreference: (next: ThemePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const noopSetPreference = (): void => {
  // Light is the only theme; nothing to change.
};

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', 'light');
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ preference: 'light', resolvedTheme: 'light', setPreference: noopSetPreference }),
    []
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider');
  return ctx;
}
