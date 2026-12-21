import { parse as parseToml } from "smol-toml";
import { validateUrlSync } from "./ssrf.ts";
import type { AnchorRegistryEntry, DiscoveryResult, DiscoveryState, Sep1Info } from "./types.ts";

export interface DiscoverOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  now?: () => number;
}

const DEFAULT_TIMEOUT = 10000;
const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;

function registrableDomain(host: string): string {
  // Simple: last two labels. Good enough for validation posture.
  const parts = host.toLowerCase().split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  return parts.slice(-2).join(".");
}

function isAllowedHost(host: string, homeDomain: string, allowed: string[]): boolean {
  const home = homeDomain.toLowerCase();
  const h = host.toLowerCase();
  if (h === home || h.endsWith("." + home)) return true;
  if (registrableDomain(h) === registrableDomain(home)) return true;
  return allowed.some((d) => {
    const dd = d.toLowerCase();
    return h === dd || h.endsWith("." + dd) || registrableDomain(h) === registrableDomain(dd);
  });
}

function ensureHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

export async function discoverSep1(
  entry: AnchorRegistryEntry,
  opts: DiscoverOptions = {}
): Promise<DiscoveryResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const now = opts.now ?? Date.now;

  const homeDomain = entry.homeDomain.trim().toLowerCase();
  let currentUrl = `https://${homeDomain}/.well-known/stellar.toml`;

  // initial SSRF check
  const initialCheck = validateUrlSync(currentUrl);
  if (!initialCheck.safe) {
    return { state: { status: "ssrf_blocked", reason: initialCheck.reason ?? "blocked" }, fetchedAt: now() };
  }

  let response: Response | null = null;
  let redirects = 0;
  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(currentUrl, { redirect: "manual", signal: controller.signal });
    } catch (err: unknown) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("abort")) {
        return { state: { status: "timeout", reason: "request timed out" }, fetchedAt: now() };
      }
      return { state: { status: "unreachable", reason: msg }, fetchedAt: now() };
    }
    clearTimeout(timer);

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) {
        return { state: { status: "unreachable", reason: "redirect without Location" }, fetchedAt: now() };
      }
      if (redirects >= maxRedirects) {
        return { state: { status: "unreachable", reason: "too many redirects" }, fetchedAt: now() };
      }
      let next: URL;
      try {
        next = new URL(loc, currentUrl);
      } catch {
        return { state: { status: "invalid_url", reason: "bad redirect target" }, fetchedAt: now() };
      }
      if (next.protocol !== "https:") {
        return { state: { status: "invalid_url", reason: "redirect not HTTPS" }, fetchedAt: now() };
      }
      const check = validateUrlSync(next.toString());
      if (!check.safe) {
        return { state: { status: "ssrf_blocked", reason: check.reason ?? "blocked" }, fetchedAt: now() };
      }
      currentUrl = next.toString();
      redirects += 1;
      continue;
    }

    response = res;
    break;
  }

  if (!response) {
    return { state: { status: "unreachable", reason: "no response" }, fetchedAt: now() };
  }

  if (!response.ok) {
    return { state: { status: "unreachable", reason: `HTTP ${response.status}` }, fetchedAt: now() };
  }

  // size cap
  const contentLength = response.headers.get("content-length");
  if (contentLength && parseInt(contentLength, 10) > maxBytes) {
    return { state: { status: "oversized", reason: "response too large" }, fetchedAt: now() };
  }

  let text: string;
  try {
    text = await response.text();
  } catch (err: unknown) {
    return { state: { status: "unreachable", reason: err instanceof Error ? err.message : String(err) }, fetchedAt: now() };
  }
  if (text.length > maxBytes) {
    return { state: { status: "oversized", reason: "response too large" }, fetchedAt: now() };
  }

  // parse TOML
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text) as Record<string, unknown>;
  } catch (err: unknown) {
    return { state: { status: "malformed_toml", reason: err instanceof Error ? err.message : String(err) }, fetchedAt: now() };
  }
  if (!parsed || typeof parsed !== "object") {
    return { state: { status: "malformed_toml", reason: "empty/invalid toml" }, fetchedAt: now() };
  }

  const allowed = entry.allowedDomains ?? [];
  const transfer = (parsed.TRANSFER_SERVER_SEP0024 ?? parsed.transfer_server_sep0024) as string | undefined;
  const webAuth = (parsed.WEB_AUTH_ENDPOINT ?? parsed.web_auth_endpoint) as string | undefined;
  const signingKey = (parsed.SIGNING_KEY ?? parsed.signing_key) as string | undefined;
  const currenciesRaw = (parsed.CURRENCIES ?? parsed.currencies) as unknown;
  const currencies: string[] = Array.isArray(currenciesRaw)
    ? currenciesRaw.map((c) => String(c))
    : typeof currenciesRaw === "string"
      ? [currenciesRaw]
      : [];

  // validate endpoints
  if (transfer !== undefined && typeof transfer === "string") {
    if (!ensureHttps(transfer)) {
      return { state: { status: "invalid_url", reason: "TRANSFER_SERVER_SEP0024 must be HTTPS" }, fetchedAt: now() };
    }
    try {
      const u = new URL(transfer);
      if (!isAllowedHost(u.hostname, homeDomain, allowed)) {
        return { state: { status: "invalid_url", reason: "endpoint host not allowed" }, fetchedAt: now() };
      }
    } catch {
      return { state: { status: "invalid_url", reason: "bad transfer server URL" }, fetchedAt: now() };
    }
  }
  if (webAuth !== undefined && typeof webAuth === "string") {
    if (!ensureHttps(webAuth)) {
      return { state: { status: "invalid_url", reason: "WEB_AUTH_ENDPOINT must be HTTPS" }, fetchedAt: now() };
    }
    try {
      const u = new URL(webAuth);
      if (!isAllowedHost(u.hostname, homeDomain, allowed)) {
        return { state: { status: "invalid_url", reason: "endpoint host not allowed" }, fetchedAt: now() };
      }
    } catch {
      return { state: { status: "invalid_url", reason: "bad web auth URL" }, fetchedAt: now() };
    }
  }

  if (!transfer) {
    return { state: { status: "missing_sep24", reason: "no TRANSFER_SERVER_SEP0024" }, fetchedAt: now() };
  }

  const info: Sep1Info = {
    homeDomain: entry.homeDomain,
    transferServerSep24: typeof transfer === "string" ? transfer : undefined,
    webAuthEndpoint: typeof webAuth === "string" ? webAuth : undefined,
    signingKey: typeof signingKey === "string" ? signingKey : undefined,
    currencies,
    raw: parsed,
  };

  return { state: { status: "ok" }, info, fetchedAt: now() };
}
