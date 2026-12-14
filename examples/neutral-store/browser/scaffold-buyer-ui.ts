import { expect, type Page } from '@playwright/test';
import { ownedAssetPrefix } from '../client-unit.mjs';

const focusMinOutlinePx = 2;

/** Verify the owned stylesheet loaded cleanly and applied non-default box/layout styling. */
export async function assertServedScaffoldStyle(page: Page): Promise<void> {
  await expect(page.locator('main')).toBeVisible();
  const result = await page.evaluate(prefix => {
    const ownedPrefix = `${prefix}/`;
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')];
    const ownedLinks = links.filter(link => new URL(link.href, location.href).pathname.startsWith(ownedPrefix));
    let ruleCount = 0;
    for (const sheet of document.styleSheets) {
      if (!sheet.href) continue;
      if (new URL(sheet.href, location.href).pathname.startsWith(ownedPrefix)) {
        try { ruleCount += sheet.cssRules.length; } catch { /* cross-origin sheets would throw */ }
      }
    }
    const main = document.querySelector('main');
    const mainStyle = main ? getComputedStyle(main) : null;
    return {
      ownedLinkCount: ownedLinks.length,
      ruleCount,
      boxSizing: mainStyle?.boxSizing ?? null,
      paddingLeft: mainStyle ? parseFloat(mainStyle.paddingLeft) : 0,
    };
  }, ownedAssetPrefix);
  expect(result.ownedLinkCount, 'owned stylesheet link element present').toBeGreaterThanOrEqual(1);
  expect(result.ruleCount, 'owned stylesheet rules loaded').toBeGreaterThan(0);
  expect(result.boxSizing, 'owned stylesheet border-box sizing applied').toBe('border-box');
  expect(result.paddingLeft, 'owned stylesheet main padding applied').toBeGreaterThan(0);
}

/** Assert the currently focused control is visible and renders >= 2px focus outline. */
export async function assertFocusVisibleRing(page: Page, selector?: string): Promise<void> {
  const state = await page.evaluate(sel => {
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body || active === document.documentElement) {
      return { focused: false, matches: false, outlineStyle: 'none', outlineWidth: 0 };
    }
    const style = getComputedStyle(active);
    return {
      focused: true,
      matches: sel ? active.matches(sel) : true,
      outlineStyle: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth) || 0,
    };
  }, selector);
  expect(state.focused, 'an element holds keyboard focus').toBe(true);
  if (selector) expect(state.matches, `focused element matches ${selector}`).toBe(true);
  expect(state.outlineStyle, 'focused element shows visible outline style').not.toBe('none');
  expect(state.outlineWidth, 'focused element outline width >= 2px').toBeGreaterThanOrEqual(focusMinOutlinePx);
}

/** Press Tab repeatedly until `selector` receives keyboard focus, then verify its focus ring. */
export async function tabToLocator(page: Page, selector: string, maxTabs = 45): Promise<void> {
  for (let step = 0; step < maxTabs; step += 1) {
    await page.keyboard.press('Tab');
    const matched = await page.evaluate(sel => Boolean(document.activeElement?.matches(sel)), selector);
    if (matched) {
      await assertFocusVisibleRing(page, selector);
      return;
    }
  }
  throw new Error(`Keyboard Tab never reached ${selector} within ${maxTabs} presses`);
}

/** Verify a programmatically focused heading has focus and suppresses focus-ring noise. */
export async function assertHeadingFocusedWithoutRing(page: Page, selector: string): Promise<void> {
  await expect.poll(() => page.evaluate(sel => {
    const active = document.activeElement;
    if (!active?.matches(sel)) return { ok: false, outline: '' };
    return { ok: true, outline: getComputedStyle(active).outlineStyle };
  }, selector)).toEqual({ ok: true, outline: 'none' });
}

/** Check horizontal document fit, clipping against ancestors, and interactive hit-testing at `width`. */
export async function assertViewportReflow(page: Page, width: number): Promise<void> {
  const report = await page.evaluate(expectedWidth => {
    const html = document.documentElement;
    const scrollWidth = html.scrollWidth;
    const clientWidth = html.clientWidth;
    const issues: string[] = [];
    if (scrollWidth > expectedWidth) {
      issues.push(`horizontal overflow: scrollWidth=${scrollWidth} > width=${expectedWidth}`);
    }
    const selectors = [
      'h1', 'h2', '[data-checkout-quote-summary] *', '[data-rosca-disclosure] *',
      '.consent', '.notice', '.refusal', 'code', 'pre',
      'button', 'a[href]', 'input', 'select',
      '[data-payment-element-host] *', '[data-card-payment-element] *',
    ];
    const seen = new Set<Element>();
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (seen.has(el)) continue;
        seen.add(el);
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        if (el.closest('[hidden]')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.left < -1 || rect.right > expectedWidth + 1) {
          issues.push(`element outside viewport: <${el.tagName.toLowerCase()}> right=${Math.round(rect.right)} > ${expectedWidth}`);
        }
        let parent = el.parentElement;
        while (parent && parent !== document.body && parent !== document.documentElement) {
          const pStyle = getComputedStyle(parent);
          if (['hidden', 'clip'].includes(pStyle.overflowX) || ['hidden', 'clip'].includes(pStyle.overflowY)) {
            const pRect = parent.getBoundingClientRect();
            if (rect.right > pRect.right + 1 || rect.left < pRect.left - 1 || rect.bottom > pRect.bottom + 1 || rect.top < pRect.top - 1) {
              issues.push(`clipped by ${parent.tagName.toLowerCase()} (${pStyle.overflowX}/${pStyle.overflowY}): <${el.tagName.toLowerCase()}>`);
            }
          }
          parent = parent.parentElement;
        }
        const isControl = el.matches('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled)');
        if (isControl) {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
          // A wrapped link's bounding-box center can land in whitespace between its lines.
          const fragments = [...el.getClientRects()].filter(part => part.width > 0 && part.height > 0);
          const tag = el.tagName.toLowerCase();
          if (!fragments.length) issues.push(`no control hit area: <${tag}>`);
          for (const part of fragments) {
            const hit = document.elementFromPoint(part.left + part.width / 2, part.top + part.height / 2);
            const label = el.closest('label');
            if (!hit || part.width < 4 || part.height < 4) {
              issues.push(`no visible control hit area: <${tag}>`);
            } else if (hit !== el && !el.contains(hit) && (!label || !label.contains(hit))) {
              issues.push(`control fragment obscured: <${tag}> covered by <${hit.tagName.toLowerCase()}>`);
            }
          }
        }
      }
    }
    return { scrollWidth, clientWidth, issues };
  }, width);
  expect(report.issues, `viewport ${width}px reflow issues`).toEqual([]);
}

/** Verify `firstSelector` precedes `secondSelector` in both DOM order and top-to-bottom visual position. */
export async function assertDomAndVisualOrder(page: Page, firstSelector: string, secondSelector: string): Promise<void> {
  const first = page.locator(firstSelector).first();
  const second = page.locator(secondSelector).first();
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  const order = await page.evaluate(([aSel, bSel]) => {
    const a = document.querySelector(aSel);
    const b = document.querySelector(bSel);
    if (!a || !b) return { dom: false, visual: false, ay: 0, by: 0 };
    const dom = Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const ar = a.getBoundingClientRect();
    const br = b.getBoundingClientRect();
    return { dom, visual: ar.top <= br.top + 1, ay: ar.top, by: br.top };
  }, [firstSelector, secondSelector] as const);
  expect(order.dom, `${firstSelector} precedes ${secondSelector} in DOM`).toBe(true);
  expect(order.visual, `${firstSelector} precedes ${secondSelector} visually (y ${order.ay} <= ${order.by})`).toBe(true);
}

/** Assert an element is visibly painted on screen (non-zero box, opacity > 0, visibility visible, opaque text color, on-screen viewport). */
async function assertVisiblyRendered(page: Page, selector: string): Promise<void> {
  const state = await page.evaluate(sel => {
    const el = document.querySelector(sel);
    if (!(el instanceof HTMLElement)) return { ok: false, reason: `missing ${sel}` };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: `${sel} has empty bounding box` };
    if (rect.right <= 0 || rect.left >= window.innerWidth) {
      return { ok: false, reason: `${sel} is positioned off-screen (left=${rect.left}, right=${rect.right}, innerWidth=${window.innerWidth})` };
    }
    const textStyle = getComputedStyle(el);
    const rgba = /^rgba?\(([\d.\s,]+)\)$/u.exec(textStyle.color);
    const parts = rgba?.[1]?.split(',').map(part => Number(part.trim()));
    if (parts && parts.length === 4 && parts[3] === 0) {
      return { ok: false, reason: `${sel} has transparent color` };
    }
    for (let cursor: Element | null = el; cursor; cursor = cursor.parentElement) {
      const style = getComputedStyle(cursor);
      if (style.visibility === 'hidden' || style.visibility === 'collapse') {
        return { ok: false, reason: `${sel} or ancestor is visibility:${style.visibility}` };
      }
      if (Number.parseFloat(style.opacity) <= 0) {
        return { ok: false, reason: `${sel} or ancestor has opacity:${style.opacity}` };
      }
    }
    return { ok: true, reason: '' };
  }, selector);
  expect(state.ok, state.reason).toBe(true);
}

/** Assert quote review summary values and ordering before consent/submit. */
export async function assertQuoteTermsPresented(page: Page, expected: {
  shippingText: string;
  taxLabel: 'Tax' | 'Tax included';
  taxText: string;
  totalText: string;
  secondTotalText?: string;
  consentSelector: string;
  submitSelector: string;
  timeoutMs?: number;
}): Promise<void> {
  const timeout = expected.timeoutMs !== undefined ? { timeout: expected.timeoutMs } : undefined;
  const summary = page.locator('[data-checkout-quote-summary]');
  const shipping = summary.locator('[data-quote-shipping]');
  const tax = summary.locator('[data-openlup-value="tax_amount"]');
  const payable = summary.locator('[data-openlup-value="payable_total"]');
  const recurring = summary.locator('[data-openlup-value="recurring_total"]');
  await expect(shipping).toBeVisible(timeout);
  await assertVisiblyRendered(page, '[data-checkout-quote-summary] [data-quote-shipping]');
  await expect(shipping).toContainText(`Shipping${expected.shippingText}`, timeout);
  await expect(tax).toBeVisible(timeout);
  await assertVisiblyRendered(page, '[data-checkout-quote-summary] [data-openlup-value="tax_amount"]');
  await expect(tax.locator('dt')).toBeVisible(timeout);
  await expect(tax.locator('dt')).toHaveText(expected.taxLabel, timeout);
  await expect(tax.locator('dd')).toBeVisible(timeout);
  await expect(tax.locator('dd')).toContainText(expected.taxText, timeout);
  await expect(payable).toBeVisible(timeout);
  await assertVisiblyRendered(page, '[data-checkout-quote-summary] [data-openlup-value="payable_total"]');
  await expect(payable).toContainText(`Total${expected.totalText}`, timeout);
  if (expected.secondTotalText) {
    await expect(recurring).toBeVisible(timeout);
    await assertVisiblyRendered(page, '[data-checkout-quote-summary] [data-openlup-value="recurring_total"]');
    await expect(recurring).toContainText(`Renewal price${expected.secondTotalText}`, timeout);
  }
  await assertDomAndVisualOrder(page, '[data-openlup-value="payable_total"]', expected.consentSelector);
  await assertDomAndVisualOrder(page, expected.consentSelector, expected.submitSelector);
}

/** Assert order total (or unavailable notice) and optional frozen card tax appear before the payable control. */
export async function assertOrderTotalPresented(page: Page, options: {
  containerSelector: string;
  actionSelector: string;
  expectedTotalText?: string;
  unavailable?: boolean;
  isCard?: boolean;
  expectedCardTaxText?: string;
}): Promise<void> {
  if (options.unavailable) {
    const totalSel = `${options.containerSelector} [data-order-total-unavailable]`;
    await expect(page.locator(totalSel).first()).toHaveText('Order total unavailable');
    await assertVisiblyRendered(page, totalSel);
    await assertDomAndVisualOrder(page, totalSel, options.actionSelector);
    return;
  }
  const totalSel = options.isCard
    ? `${options.containerSelector} [data-card-payment-total]`
    : `${options.containerSelector} [data-order-total]`;
  await expect(page.locator(totalSel).first()).toContainText(options.expectedTotalText!);
  await assertVisiblyRendered(page, totalSel);
  await assertDomAndVisualOrder(page, totalSel, options.actionSelector);
  if (options.expectedCardTaxText !== undefined) {
    const taxSel = `${options.containerSelector} [data-order-tax]`;
    await expect(page.locator(taxSel).first()).toContainText(options.expectedCardTaxText);
    await assertVisiblyRendered(page, taxSel);
    await assertDomAndVisualOrder(page, taxSel, options.actionSelector);
  }
}
