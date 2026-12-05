import React, { createContext, useCallback, useContext, useState } from 'react';

interface LiveAnnouncerContextValue {
  announcePolite: (msg: string) => void;
  announceAssertive: (msg: string) => void;
}

const LiveAnnouncerContext = createContext<LiveAnnouncerContextValue | null>(null);

export const LiveAnnouncerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [politeMsg, setPoliteMsg] = useState('');
  const [assertiveMsg, setAssertiveMsg] = useState('');

  const announcePolite = useCallback((msg: string) => {
    setPoliteMsg(msg);
  }, []);

  const announceAssertive = useCallback((msg: string) => {
    setAssertiveMsg(msg);
  }, []);

  return (
    <LiveAnnouncerContext.Provider value={{ announcePolite, announceAssertive }}>
      {children}
      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {politeMsg}
      </div>
      <div className="visually-hidden" aria-live="assertive" aria-atomic="true">
        {assertiveMsg}
      </div>
    </LiveAnnouncerContext.Provider>
  );
};

export function useLiveAnnouncer(): LiveAnnouncerContextValue {
  const ctx = useContext(LiveAnnouncerContext);
  if (!ctx) throw new Error('useLiveAnnouncer must be used within LiveAnnouncerProvider');
  return ctx;
}
