/** HL accepts 5 significant digits and 6 - szDecimals decimals. Whole numbers are always fine. */
export function formatPrice(value, szDecimals) {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`Invalid price: ${value}`);
  if (price >= 10_000) return Math.round(price).toString();
  const decimals = 6 - szDecimals;
  return Number(Number(price.toPrecision(5)).toFixed(decimals)).toFixed(decimals);
}

export function formatSize(value, szDecimals) {
  return Number(value).toFixed(szDecimals);
}
