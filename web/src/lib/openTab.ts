import { createContext, useContext } from 'react';
import type { ViewTarget } from './liveRoute';

/** Anything that can become an in-app tab: a run page or one of the generic view targets. */
export type TabTarget = ViewTarget | { kind: 'run'; runId: string };

export interface OpenTabApi {
  open: (target: TabTarget, title: string) => void;
  href: (target: TabTarget, title: string) => string;
  /** True when the target is the tab already being shown, so its "open in tab" affordance is hidden. */
  isCurrent: (target: TabTarget) => boolean;
}

export const OpenTabContext = createContext<OpenTabApi | null>(null);

export function useOpenTab(): OpenTabApi | null {
  return useContext(OpenTabContext);
}
