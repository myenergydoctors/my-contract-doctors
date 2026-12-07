export function normalizeSourceText(value: string): string {
  return value.normalize("NFKC").replace(/\u00ad/g, "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
}

const NEGATIONS = new Set(["no", "not", "never", "without", "unless", "except"]);
/** How far (in tokens) a quoted number may sit from its words. Filled-in PDF forms put field values out of reading order. */
const NUMBER_WINDOW = 30;

type Token = { text: string; numeric: boolean };
function sourceTokens(value: string): Token[] {
  return (normalizeSourceText(value).toLowerCase().match(/[a-z]+|\d+(?:[.,]\d+)*/g) ?? [])
    .map(token => (/\d/.test(token) ? { text: token.replace(/,/g, ""), numeric: true } : { text: token, numeric: false }));
}

/**
 * True when the quote is printed on its page. Compared word by word, so
 * punctuation, quote style ('Customer' for "Customer") and spacing do not
 * matter, but every word must appear in order. Each sentence, and each piece
 * around a "..." or line break, must be on the page; the model sometimes joins
 * sentences in a different order than the text layer prints them. Numbers must
 * match exactly and sit near their words, since form fields are often out of
 * reading order ("per garment. $ 0.25"). A match right after a negation the
 * quote dropped ("No minimum billing" quoted as "minimum billing") does not count.
 */
export function quoteIsOnPage(quote: string, sourcePage: number | null, pages: string[]): boolean {
  if (!Number.isInteger(sourcePage) || sourcePage < 1 || sourcePage > pages.length) return false;
  const page = sourceTokens(pages[sourcePage - 1] ?? "");
  if (!page.length) return false;
  // A long clause can run onto the next page; it must still start on its own page.
  const continued = [...page, ...sourceTokens(pages[sourcePage] ?? "")];
  const segments = String(quote || "").split(/\.{3,}|…|\n+|[.;]\s+/).map(sourceTokens).filter(segment => segment.length);
  if (!segments.length || !segments.some(segment => segment.some(token => !token.numeric))) return false;
  return segments.every((segment, index) => segmentIsIn(segment, index === 0 ? page : continued));
}

function segmentIsIn(segment: Token[], page: Token[]): boolean {
  const words = segment.filter(token => !token.numeric).map(token => token.text);
  const numbers = segment.filter(token => token.numeric).map(token => token.text);
  if (!words.length) return numbers.every(number => page.some(token => token.numeric && token.text === number));
  const pageWords = page.map((token, index) => ({ token, index })).filter(({ token }) => !token.numeric);
  for (let start = 0; start + words.length <= pageWords.length; start++) {
    if (!words.every((word, offset) => pageWords[start + offset].token.text === word)) continue;
    if (start > 0 && NEGATIONS.has(pageWords[start - 1].token.text)) continue;
    const first = pageWords[start].index, last = pageWords[start + words.length - 1].index;
    const nearby = page.slice(Math.max(0, first - NUMBER_WINDOW), last + NUMBER_WINDOW + 1).filter(token => token.numeric).map(token => token.text);
    if (numbers.every(number => nearby.includes(number))) return true;
  }
  return false;
}

export function validAgreementDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}
