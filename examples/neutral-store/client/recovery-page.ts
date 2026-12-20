import type { PageContext } from './context.ts';
import { routes } from '../shared/routes.ts';
import { demoRecoveryConfiguration } from '../shared/recovery-config.ts';
import { readRecoveryView, recoveryDetail } from '../shared/account-client.ts';
import { el, link, button } from './dom.ts';
import { nativeActions } from './forms.ts';
export function authenticatedRepairPage(context: PageContext): HTMLElement {
  const copy = context.config.recovery ?? demoRecoveryConfiguration;
  const state = el('section', { class: 'panel', 'aria-live': 'polite' }, el('p', {}, context.t('loading')));
  const page = el('div', {}, el('h1', {}, context.t('repair')), state,
    el('p', {}, copy.states.support[context.locale]),
    link(context.t('support'), routes.support[context.locale]),
    el('p', { class: 'notice' }, context.t('subscriptionInvariant')), nativeActions(context, ['N6']));
  const request = async (action: 'read' | 'authorize', orderRef?: string, expectedAttempt?: number) => {
    state.replaceChildren(el('p', {}, context.t('loading')));
    const view = await readRecoveryView(action, context.locale, orderRef, expectedAttempt);
    if (!page.isConnected) return;
    const value = view.state;
    state.replaceChildren(el('p', {}, copy.states[value][context.locale]));
    const detail = recoveryDetail(view, context.locale);
    if (detail) state.append(el('p', {}, detail));
    if (value === 'login_required') {
      state.append(link(context.t('signIn'), routes.auth[context.locale]));
      state.append(button(context.t('continue'), () => { void request('read'); }));
    }
    if (value === 'awaiting_confirmation' || value === 'exhausted') {
      state.append(button(context.t('repairAction'), () => { void request('authorize', view.renewal?.orderRef, view.renewal?.failedAttempts); }));
    }
    if (value === 'authorized_retry' || value === 'awaiting_confirmation') {
      state.append(button(context.t('continue'), () => { void request('read'); }));
    }
  };
  void request('read');
  return page;
}
