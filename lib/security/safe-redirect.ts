// Post-login redirects must stay on this site. A "starts with / but not //"
// check still lets "/%09/evil.example" or "/\evil.example" through, because
// browsers strip tabs and treat backslashes as slashes when resolving them.
// Resolve against a fixed origin and keep the result only if it stays there.
const BASE = "https://same-origin.invalid";

export function safeRedirectPath(value: string | null | undefined, fallback: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return fallback;
  }
  if (decoded.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(decoded)) return fallback;
  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return fallback;
  }
  if (url.origin !== BASE) return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}
