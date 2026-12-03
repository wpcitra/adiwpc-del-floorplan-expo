// The private discount of a booth as one comparable value. The Studio keeps the value it received from the server in
// `boothData.discountBase`; on save, a discount equal to its base was not edited there, so the stored one stays
// (AGENTS.md §48). Accepts booth rows (snake_case) and boothData (camelCase).
export const discountKeyOf = (b = {}) => [
  b.discount_type || b.discountType || 'nominal',
  Number(b.discount_value ?? b.discountValue) || 0,
  Number(b.discount_amount ?? b.discountAmount) || 0,
  String(b.discount_reason ?? b.discountReason ?? '').trim()
].join('|');

/** Was the discount of this booth changed in the page that saves it? `stored` = the booth row in the database. */
export function discountEditedInPage(booth, stored) {
  const base = booth.discountBase ?? booth.discount_base;
  if (base) return discountKeyOf(booth) !== base;
  // A page that sends no base (opened before this rule): an empty discount never erases a stored one
  return Number(booth.discount_amount ?? booth.discountAmount) > 0 || !(Number(stored.discount_amount) > 0);
}
