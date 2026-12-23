const fixtureBanner = '<aside class="demo-banner" data-openlup-fixture-banner role="status">Fixture preview. Orders and payments are simulated.</aside>'
  + '<nav class="demo-banner-guidance" data-openlup-fixture-guidance aria-label="Fixture state addresses">Preview states: <a href="/api/fixtures/state/browse.default">Browse</a> · <a href="/api/fixtures/state/cart.with_selection">Cart</a> · <a href="/api/fixtures/state/checkout.consent_required">Checkout</a> · <a href="/api/fixtures/state/account.signed_in">Account</a></nav>';

export const addFixtureBanner = (html: string) => insertAfterBody(html, fixtureBanner);

export function insertAfterBody(html: string, element: string): string | undefined {
  // Match whole tags so comments and quoted attribute values cannot supply the body tag.
  const tag = /[^<]+|<!--[\s\S]*?(?:-->|$)|<[!?][^>]*>|<(\/?[a-z][^\t\n\f\r /<>"']*)(?=[\t\n\f\r />])(?:[^"'<>]|"[^"]*"|'[^']*')*>/iuy;
  let templateDepth = 0;
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    const name = match[1]?.toLowerCase();
    if (name === 'template') templateDepth++;
    if (name === '/template' && templateDepth > 0) templateDepth--;
    if (name === 'body' && templateDepth === 0) {
      const offset = tag.lastIndex;
      return html.slice(0, offset) + element + html.slice(offset);
    }
    if (name === 'plaintext' || name === 'frameset') return;
    if (name && /^(?:script|style|title|textarea|xmp|iframe|noembed|noframes|noscript)$/u.test(name)) {
      const closingTag = new RegExp(`</${name}[\\t\\n\\f\\r ]*>`, 'giu');
      closingTag.lastIndex = tag.lastIndex;
      if (!closingTag.exec(html)) return;
      tag.lastIndex = closingTag.lastIndex;
    }
  }
}
