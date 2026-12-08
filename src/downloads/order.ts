/**
 * Order keys for the download queue (DESIGN-DOWNLOAD-QUEUE §2.2): strings
 * that sort between their neighbours, so moving one entry rewrites only that
 * entry's file and no file holds the whole order for two writers to fight
 * over.
 *
 * Keys are over a 62-character alphabet in its byte order and never end in
 * its lowest character, which is what guarantees there is always room
 * before any key.
 */

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * A key strictly between `before` and `after`. `before` null means "before
 * everything", `after` null "after everything". Throws when `before` does
 * not sort first, which is a caller's mistake rather than a state.
 */
export function keyBetween(
  before: string | null,
  after: string | null,
): string {
  const a = before ?? "";
  if (after !== null && !(a < after)) {
    throw new RangeError(`no key between "${a}" and "${after}"`);
  }
  let upper: string | null = after;
  let out = "";
  for (let i = 0;; i++) {
    const low = i < a.length ? DIGITS.indexOf(a[i]!) : 0;
    const high = upper !== null && i < upper.length
      ? DIGITS.indexOf(upper[i]!)
      : DIGITS.length;
    if (low === high) {
      out += DIGITS[low];
      continue;
    }
    const mid = Math.floor((low + high) / 2);
    if (mid > low) return out + DIGITS[mid];
    // Adjacent digits: take the lower one, and from here on anything above
    // `a`'s remainder is still below `upper`.
    out += DIGITS[low];
    upper = null;
  }
}

/** `n` keys in order, all between `before` and `after`. */
export function keysBetween(
  before: string | null,
  after: string | null,
  n: number,
): string[] {
  const keys: string[] = [];
  let low = before;
  for (let i = 0; i < n; i++) {
    const key = keyBetween(low, after);
    keys.push(key);
    low = key;
  }
  return keys;
}
