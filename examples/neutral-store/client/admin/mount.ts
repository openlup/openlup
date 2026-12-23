import { createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { StoreConfig } from '../../shared/config.ts';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions } from './admin-extensions.ts';
import { AdminShell, type OperatorAccess } from './AdminShell.ts';

export function mountAdminWorkspace(
  container: HTMLElement,
  options: {
    readonly locale: Locale;
    readonly config: StoreConfig;
    readonly extensions?: AdminWorkspaceExtensions;
    readonly onAccess?: (access: OperatorAccess) => void;
  },
): () => void {
  const root: Root = createRoot(container);
  root.render(h(AdminShell, {
    locale: options.locale,
    config: options.config,
    ...(options.onAccess ? { onAccess: options.onAccess } : {}),
    ...(options.extensions ? { extensions: options.extensions } : {}),
  }));
  return () => {
    root.unmount();
  };
}
