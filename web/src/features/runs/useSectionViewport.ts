import { useCallback, useEffect, useRef, useState, type UIEvent } from 'react';

export function useSectionViewport(viewMode: string, focus: unknown) {
  const [visibleSections, setVisibleSections] = useState<Set<string>>(() => new Set());
  const [scrollDirection, setScrollDirection] = useState<'down' | 'up'>('down');
  const lastScrollTopRef = useRef(0);
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  const sectionNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const sectionObserverRef = useRef<IntersectionObserver | null>(null);
  // Track which expanded sections are currently in (or within 140px of) the scroll viewport so
  // P0 fetches strictly target what the user sees, while adjacent sections/pages prefetch as P1.
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const rootEl = canvasScrollRef.current;
    const observer = new IntersectionObserver(
      entries => {
        setVisibleSections(prev => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const name = (entry.target as HTMLElement).dataset.sectionName;
            if (!name) continue;
            if (entry.isIntersecting) {
              if (!next.has(name)) {
                next.add(name);
                changed = true;
              }
            } else if (next.has(name)) {
              next.delete(name);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { root: rootEl, rootMargin: '140px 0px', threshold: 0 },
    );
    sectionObserverRef.current = observer;
    for (const node of sectionNodesRef.current.values()) {
      observer.observe(node);
    }
    return () => {
      observer.disconnect();
      if (sectionObserverRef.current === observer) sectionObserverRef.current = null;
    };
  }, [viewMode, focus]);

  const registerSectionNode = useCallback((sectionName: string, el: HTMLDivElement | null) => {
    const prev = sectionNodesRef.current.get(sectionName);
    if (prev && prev !== el) {
      sectionObserverRef.current?.unobserve(prev);
      sectionNodesRef.current.delete(sectionName);
    }
    if (el) {
      el.dataset.sectionName = sectionName;
      sectionNodesRef.current.set(sectionName, el);
      sectionObserverRef.current?.observe(el);
    }
  }, []);

  const onScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const top = e.currentTarget.scrollTop;
    const delta = top - lastScrollTopRef.current;
    if (Math.abs(delta) >= 24) {
      lastScrollTopRef.current = top;
      setScrollDirection(delta > 0 ? 'down' : 'up');
    }
  }, []);
  const prioritize = useCallback((name: string) => {
    setVisibleSections(prev => prev.has(name) ? prev : new Set(prev).add(name));
  }, []);

  return { visibleSections, scrollDirection, canvasScrollRef, registerSectionNode, onScroll, prioritize };
}
