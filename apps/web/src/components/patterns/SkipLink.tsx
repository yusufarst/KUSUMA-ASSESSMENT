import React from 'react';

export const SkipLink: React.FC<{ href?: string; label: string }> = ({
  href = '#page-header-heading',
  label,
}) => (
  <a
    href={href}
    className="visually-hidden fixed left-3 top-3 z-50 rounded-lg border-2 border-[var(--ring-focus)] bg-[var(--bg-surface)] px-4 py-2 text-sm font-bold text-[var(--brand-primary)] shadow-lg"
  >
    {label}
  </a>
);
