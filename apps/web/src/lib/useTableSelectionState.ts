import { useCallback, useEffect, useState } from 'react';

export function useTableSelectionState(resetDepsKey: string) {
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [allFilteredMode, setAllFilteredMode] = useState(false);

  useEffect(() => {
    setSelectedKeys(new Set());
    setAllFilteredMode(false);
  }, [resetDepsKey]);

  const toggleRow = useCallback((key: string) => {
    setAllFilteredMode(false);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleAllPage = useCallback((pageKeys: string[]) => {
    setAllFilteredMode(false);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      const allSelected = pageKeys.length > 0 && pageKeys.every((k) => next.has(k));
      if (allSelected) {
        pageKeys.forEach((k) => next.delete(k));
      } else {
        pageKeys.forEach((k) => next.add(k));
      }
      return next;
    });
  }, []);

  const selectAllFiltered = useCallback((allKeys: string[]) => {
    setSelectedKeys(new Set(allKeys));
    setAllFilteredMode(true);
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedKeys(new Set());
    setAllFilteredMode(false);
  }, []);

  return {
    selectedKeys,
    allFilteredMode,
    toggleRow,
    toggleAllPage,
    selectAllFiltered,
    clearSelection,
  };
}
