import type { Page } from '@playwright/test';

/**
 * Types a fictional buyer into the empty checkout fields, as a buyer of a store must. Only the fixture preview
 * starts with such values. The postal code comes last, so a review that names it holds every detail. A given
 * e-mail address always replaces the one in the field.
 */
export async function fillBuyer(page: Page, email?: string): Promise<void> {
  const input = (name: string) => page.locator(`main input[name="${name}"]`);
  await input('postalCode').waitFor();
  if (email !== undefined) await input('email').fill(email);
  const region = await input('subdivisionCode').count() > 0;
  for (const [name, value] of Object.entries({
    firstName: 'Example', lastName: 'Buyer', phone: '+48500100200',
    line1: 'Example Street 1', city: 'Example City', ...(region ? { subdivisionCode: 'NY' } : {}),
    postalCode: region ? '10001' : '00-001',
  })) if (!await input(name).inputValue()) await input(name).fill(value);
  // The page asks for a new review when the last edited field loses the focus.
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
}
