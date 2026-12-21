import { validateUrlSync } from "./ssrf.ts";
import type { AnchorCapability, AnchorRegistryEntry, CapabilityAsset, CapabilityState } from "./types.ts";

export interface ProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
  cache?: Map<string, AnchorCapability>;
}

const DEFAULT_TIMEOUT = 10000;
const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_TTL = 5 * 60 * 1000;

function toStr(v: unknown): string {
  if (v === undefined || v === null) return "0";
  return String(v);
}

function normaliseAsset(raw: unknown, fallbackCode?: string, fallbackIssuer?: string): CapabilityAsset | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const code = String(r.code ?? r.asset_code ?? r.assetCode ?? fallbackCode ?? "");
  if (!code) return null;
  const issuer = String(r.issuer ?? r.asset_issuer ?? r.assetIssuer ?? fallbackIssuer ?? "");
  const enabled = r.enabled === undefined ? true : Boolean(r.enabled);
  return {
    code,
    issuer,
    feeFixed: toStr(r.fee_fixed ?? r.feeFixed ?? r.fixed_fee ?? "0"),
    feePercent: toStr(r.fee_percent ?? r.feePercent ?? r.percent_fee ?? "0"),
    minAmount: r.min_amount !== undefined || r.minAmount !== undefined ? toStr(r.min_amount ?? r.minAmount) : undefined,
    maxAmount: r.max_amount !== undefined || r.maxAmount !== undefined ? toStr(r.max_amount ?? r.maxAmount) : undefined,
    enabled,
  };
}

function normaliseWithdraw(withdraw: unknown): CapabilityAsset[] {
  const assets: CapabilityAsset[] = [];
  if (!withdraw) return assets;
  if (Array.isArray(withdraw)) {
    for (const item of withdraw) {
      const a = normaliseAsset(item);
      if (a) assets.push(a);
    }
    return assets;
  }
  if (typeof withdraw === "object") {
    const obj = withdraw as Record<string, unknown>;
    for (const [key, val] of Object.entries(obj)) {
      // key may be "CODE" or "CODE:ISSUER"
      let fallbackCode = key;
      let fallbackIssuer = "";
      if (key.includes(":")) {
        const [c, i] = key.split(":");
        fallbackCode = c;
        fallbackIssuer = i;
      }
      if (val && typeof val === "object") {
        const a = normaliseAsset(val, fallbackCode, fallbackIssuer);
        if (a) assets.push(a);
      } else {
        // boolean enabled shorthand
        assets.push({
          code: fallbackCode,
          issuer: fallbackIssuer,
          feeFixed: "0",
          feePercent: "0",
          enabled: Boolean(val),
        });
      }
    }
  }
  return assets;
}

function cacheKey(transferServer: string): string {
  return transferServer;
}

export async function probeCapabilities(
  transferServer: string,
  opts: ProbeOptions = {}
): Promise<CapabilityState> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL;
  const now = opts.now ?? Date.now;
  const cache = opts.cache ?? capabilityCache;

  const check = validateUrlSync(transferServer);
  if (!check.safe) {
    return { status: "unreachable", reason: check.reason ?? "blocked" };
  }

  // Build info URL
  let infoUrl: string;
  try {
    const u = new URL(transferServer);
    infoUrl = `${u.origin}${u.pathname.replace(/\/$/, "")}/info`;
  } catch {
    return { status: "malformed", reason: "bad transfer server URL" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(infoUrl, { signal: controller.signal });
  } catch (err: unknown) {
    clearTimeout(timer);
    const msg = err instanceof Error ? err.message : String(err);
    // try stale cache
    const cached = cache.get(cacheKey(transferServer));
    if (cached) {
      const stale = { ...cached, stale: true, fetchedAt: cached.fetchedAt };
      return { status: "ok", capability: stale };
    }
    if (msg.toLowerCase().includes("abort")) return { status: "unreachable", reason: "request timed out" };
    return { status: "unreachable", reason: msg };
  }
  clearTimeout(timer);

  if (!res.ok) {
    const cached = cache.get(cacheKey(transferServer));
    if (cached) {
      return { status: "ok", capability: { ...cached, stale: true } };
    }
    return { status: "unreachable", reason: `HTTP ${res.status}` };
  }

  const cl = res.headers.get("content-length");
  if (cl && parseInt(cl, 10) > maxBytes) {
    return { status: "unreachable", reason: "response too large" };
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err: unknown) {
    return { status: "unreachable", reason: err instanceof Error ? err.message : String(err) };
  }
  if (text.length > maxBytes) {
    return { status: "unreachable", reason: "response too large" };
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err: unknown) {
    return { status: "malformed", reason: err instanceof Error ? err.message : String(err) };
  }
  if (!json || typeof json !== "object") {
    return { status: "malformed", reason: "empty/invalid json" };
  }

  const obj = json as Record<string, unknown>;
  const withdraw = obj.withdraw ?? obj.withdrawal;
  const assets = normaliseWithdraw(withdraw);

  const cap: AnchorCapability = {
    homeDomain: "",
    transferServer,
    assets,
    fetchedAt: now(),
    ttlMs,
    stale: false,
  };
  cache.set(cacheKey(transferServer), cap);
  return { status: "ok", capability: cap };
}

// Module-level cache
export const capabilityCache = new Map<string, AnchorCapability>();

export function getCachedCapability(transferServer: string, now: () => number = Date.now): AnchorCapability | undefined {
  const c = capabilityCache.get(cacheKey(transferServer));
  if (!c) return undefined;
  const age = now() - c.fetchedAt;
  const stale = age > c.ttlMs;
  return stale ? { ...c, stale: true } : c;
}

export function clearCapabilityCache(): void {
  capabilityCache.clear();
}

export async function getCapabilities(
  entry: AnchorRegistryEntry,
  discovery: { transferServerSep24?: string } | string,
  opts: ProbeOptions = {}
): Promise<CapabilityState> {
  const transferServer =
    typeof discovery === "string" ? discovery : discovery.transferServerSep24 ?? "";
  if (!transferServer) {
    return { status: "malformed", reason: "no transfer server" };
  }
  // Check cache freshness
  const now = opts.now ?? Date.now;
  const cached = (opts.cache ?? capabilityCache).get(cacheKey(transferServer));
  if (cached && now() - cached.fetchedAt <= cached.ttlMs) {
    return { status: "ok", capability: { ...cached, homeDomain: entry.homeDomain, stale: false } };
  }
  const result = await probeCapabilities(transferServer, { ...opts, now });
  if (result.status === "ok") {
    result.capability.homeDomain = entry.homeDomain;
  }
  // asset-not-supported handling is left to caller; here just return.
  return result;
}

export function findCapabilityAsset(
  cap: AnchorCapability,
  code: string,
  issuer: string
): CapabilityAsset | undefined {
  return cap.assets.find((a) => a.code === code && a.issuer === issuer);
}
