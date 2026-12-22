export const DEFAULT_DAY_PASS_CENTS = 2000;
const MAX_DAY_PASS_CENTS = 100000;

export function isValidDayPassPrice(cents) {
  return Number.isSafeInteger(cents) && cents > 0 && cents <= MAX_DAY_PASS_CENTS;
}

export function dayPassPriceCents(settings) {
  const cents = Number(settings?.day_pass_price_cents);
  return isValidDayPassPrice(cents) ? cents : DEFAULT_DAY_PASS_CENTS;
}
