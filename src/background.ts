const DEFAULT_THRESHOLD_DAYS = 30;
const CACHE_TTL_MS = 1000 * 60 * 60 * 4; // 4 hours
const UNAVAILABLE_CACHE_TTL_MS = 1000 * 60 * 5; // 5 minutes: transient failures are retried soon
const RDAP_TIMEOUT_MS = 10000;
const RDAP_ATTEMPTS = 2;
const BOOTSTRAP_URL = "https://data.iana.org/rdap/dns.json";
const BOOTSTRAP_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours
const IGNORE_DURATION_MS = 1000 * 60 * 60 * 24; // 24 hours

interface IgnoredDomains {
  [domain: string]: number; // domain -> expiry timestamp
}

interface DomainCheckResult {
  domain: string;
  creationDate: string | null;
  ageDays: number | null;
  isRecent: boolean;
  status: "danger" | "safe" | "unknown" | "ignored";
  // Only set when status is "unknown":
  // - "unsupported": the registry has no RDAP service or no registration data for this domain
  // - "unavailable": the lookup failed (timeout, network error, rate limit...) and may work later
  reason?: "unsupported" | "unavailable";
  checkedAt: number;
}

type LookupResult =
  | { kind: "found"; creationDate: string }
  | { kind: "unsupported" }
  | { kind: "unavailable" };

interface RDAPBootstrap {
  services: [string[], string[]][];
}

interface RDAPEvent {
  eventAction: string;
  eventDate: string;
}

interface RDAPResponse {
  events?: RDAPEvent[];
}

const cache = new Map<string, DomainCheckResult>();
const inFlight = new Map<string, Promise<DomainCheckResult>>();

function extractRootDomain(hostname: string): string {
  const parts = hostname.replace(/^www\./, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  const twoPartTLDs = [
    "co.uk", "org.uk", "ac.uk", "gov.uk",
    "co.jp", "or.jp", "ne.jp",
    "com.au", "net.au", "org.au",
    "com.br", "org.br",
    "co.nz", "org.nz",
    "co.kr", "or.kr",
    "co.in", "net.in", "org.in",
    "com.mx", "org.mx",
    "co.za",
  ];
  const lastTwo = parts.slice(-2).join(".");
  if (twoPartTLDs.includes(lastTwo)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

function daysSince(dateStr: string): number {
  const created = new Date(dateStr);
  const now = new Date();
  return Math.floor((now.getTime() - created.getTime()) / (1000 * 60 * 60 * 24));
}

const LOCAL_TLDS = ["localhost", "local", "test", "internal", "lan", "home", "arpa", "example", "invalid", "onion"];

// Hosts that can never be looked up in a public registry: localhost, IP addresses,
// single-label intranet names and reserved / local-network TLDs.
function isLocalOrIpHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (host.startsWith("[") || host.includes(":")) return true; // IPv6
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv4
  if (!host.includes(".")) return true; // localhost, intranet hostnames
  const tld = host.slice(host.lastIndexOf(".") + 1);
  return LOCAL_TLDS.includes(tld);
}

function isSkippableDomain(domain: string): boolean {
  const skip = [
    "google.com", "google.fr", "youtube.com", "facebook.com",
    "twitter.com", "x.com", "github.com", "wikipedia.org",
    "amazon.com", "amazon.fr", "microsoft.com", "apple.com",
    "linkedin.com", "reddit.com", "instagram.com", "whatsapp.com",
    "netflix.com", "discord.com", "cloudflare.com", "mozilla.org",
    "tiktok.com", "snapchat.com", "paypal.com", "adobe.com",
  ];

  return skip.includes(domain);
}

// Returns the registrable domain to check for a hostname, or null when the host
// must not be checked (local address, IP, well-known domain).
function domainToCheck(hostname: string): string | null {
  if (isLocalOrIpHost(hostname)) return null;
  const domain = extractRootDomain(hostname.toLowerCase().replace(/\.$/, ""));
  if (isSkippableDomain(domain)) return null;
  return domain;
}

let bootstrapPromise: Promise<Map<string, string> | null> | null = null;

function parseBootstrap(data: RDAPBootstrap): Map<string, string> {
  const map = new Map<string, string>();
  for (const [tlds, urls] of data.services) {
    // Prefer https; host_permissions only cover https registry hosts.
    const url = urls.find((u) => u.startsWith("https://")) ?? urls[0];
    if (!url) continue;
    const base = url.replace(/^http:\/\//, "https://").replace(/\/?$/, "/");
    for (const tld of tlds) map.set(tld.toLowerCase(), base);
  }
  return map;
}

// IANA's RDAP bootstrap registry (TLD -> registry RDAP server). Querying the
// registry directly avoids rdap.org's redirect hop, which regularly takes several seconds.
function getBootstrap(): Promise<Map<string, string> | null> {
  if (!bootstrapPromise) {
    bootstrapPromise = loadBootstrap().then((map) => {
      if (!map) bootstrapPromise = null; // retry on next lookup
      return map;
    });
  }
  return bootstrapPromise;
}

async function loadBootstrap(): Promise<Map<string, string> | null> {
  let stored: { fetchedAt: number; data: RDAPBootstrap } | undefined;
  try {
    stored = (await chrome.storage.local.get("rdapBootstrap")).rdapBootstrap as typeof stored;
    if (stored && Date.now() - stored.fetchedAt < BOOTSTRAP_TTL_MS) {
      return parseBootstrap(stored.data);
    }
  } catch {
    // ignore storage errors
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RDAP_TIMEOUT_MS);
  try {
    const res = await fetch(BOOTSTRAP_URL, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data: RDAPBootstrap = await res.json();
    await chrome.storage.local.set({ rdapBootstrap: { fetchedAt: Date.now(), data } });
    return parseBootstrap(data);
  } catch (err: unknown) {
    console.warn("[YoungDomainGuard] RDAP bootstrap fetch failed:", err instanceof Error ? err.message : err);
    // A stale copy is still far better than nothing.
    return stored ? parseBootstrap(stored.data) : null;
  } finally {
    clearTimeout(timeout);
  }
}

async function rdapUrlFor(domain: string): Promise<string | null> {
  const bootstrap = await getBootstrap();
  if (!bootstrap) return `https://rdap.org/domain/${domain}`;
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  const base = bootstrap.get(tld);
  return base ? `${base}domain/${domain}` : null;
}

async function fetchRDAPOnce(url: string, domain: string): Promise<LookupResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RDAP_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { Accept: "application/rdap+json, application/json" },
    });

    if (!res.ok) {
      console.warn(`[YoungDomainGuard] RDAP returned ${res.status} for ${domain}`);
      // 404 = registry has no data for it; rate limits and server errors are transient.
      return res.status === 404 ? { kind: "unsupported" } : { kind: "unavailable" };
    }

    const data: RDAPResponse = await res.json();

    if (data.events && Array.isArray(data.events)) {
      const registration = data.events.find(
        (e) => e.eventAction === "registration"
      );
      if (registration && registration.eventDate) {
        return { kind: "found", creationDate: registration.eventDate };
      }
    }

    console.warn(`[YoungDomainGuard] No registration event found for ${domain}`);
    return { kind: "unsupported" };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      console.warn(`[YoungDomainGuard] RDAP timeout for ${domain}`);
    } else if (err instanceof Error) {
      console.warn(`[YoungDomainGuard] RDAP error for ${domain}:`, err.message);
    }
    return { kind: "unavailable" };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchRDAPCreationDate(domain: string): Promise<LookupResult> {
  const url = await rdapUrlFor(domain);
  if (!url) {
    console.warn(`[YoungDomainGuard] No RDAP service for ${domain}`);
    return { kind: "unsupported" };
  }

  let result: LookupResult = { kind: "unavailable" };
  for (let attempt = 0; attempt < RDAP_ATTEMPTS && result.kind === "unavailable"; attempt++) {
    result = await fetchRDAPOnce(url, domain);
  }
  return result;
}

function isCacheFresh(result: DomainCheckResult): boolean {
  const ttl = result.reason === "unavailable" ? UNAVAILABLE_CACHE_TTL_MS : CACHE_TTL_MS;
  return Date.now() - result.checkedAt < ttl;
}

function checkDomain(domain: string): Promise<DomainCheckResult> {
  const cached = cache.get(domain);
  if (cached && isCacheFresh(cached)) {
    return Promise.resolve(cached);
  }

  // Share one lookup between concurrent requests (tab load + popup + context menu).
  let pending = inFlight.get(domain);
  if (!pending) {
    pending = lookupDomain(domain).finally(() => inFlight.delete(domain));
    inFlight.set(domain, pending);
  }
  return pending;
}

async function lookupDomain(domain: string): Promise<DomainCheckResult> {
  const lookup = await fetchRDAPCreationDate(domain);

  let result: DomainCheckResult;
  if (lookup.kind === "found") {
    const age = daysSince(lookup.creationDate);
    const thresholdDays = await getThreshold();
    const isRecent = age <= thresholdDays;
    result = {
      domain,
      creationDate: lookup.creationDate,
      ageDays: age,
      isRecent,
      status: isRecent ? "danger" : "safe",
      checkedAt: Date.now(),
    };
  } else {
    result = {
      domain,
      creationDate: null,
      ageDays: null,
      isRecent: false,
      status: "unknown",
      reason: lookup.kind,
      checkedAt: Date.now(),
    };
  }

  cache.set(domain, result);
  return result;
}

async function getIgnoredDomains(): Promise<IgnoredDomains> {
  try {
    const data = await chrome.storage.local.get("ignoredDomains");
    return (data.ignoredDomains as IgnoredDomains) || {};
  } catch {
    return {};
  }
}

async function isIgnored(domain: string): Promise<boolean> {
  const ignored = await getIgnoredDomains();
  const expiry = ignored[domain];
  if (!expiry) return false;
  if (Date.now() > expiry) {
    delete ignored[domain];
    await chrome.storage.local.set({ ignoredDomains: ignored });
    return false;
  }
  return true;
}

async function ignoreDomain(domain: string): Promise<void> {
  const ignored = await getIgnoredDomains();
  ignored[domain] = Date.now() + IGNORE_DURATION_MS;
  await chrome.storage.local.set({ ignoredDomains: ignored });
  rebuildContextMenu();
}

async function rebuildContextMenu(): Promise<void> {
  if (!chrome.contextMenus) return;
  try {
    await chrome.contextMenus.removeAll();

    chrome.contextMenus.create({
      id: "dg-check-link",
      title: chrome.i18n.getMessage("checkLinkMenuTitle"),
      contexts: ["link"],
    });

    const ignored = await getIgnoredDomains();
    const active = Object.entries(ignored).filter(([, expiry]) => Date.now() < expiry);

    chrome.contextMenus.create({
      id: "dg-root",
      title: chrome.i18n.getMessage("contextMenuTitle"),
      contexts: ["all"],
    });

    if (active.length === 0) {
      chrome.contextMenus.create({
        id: "dg-empty",
        parentId: "dg-root",
        title: chrome.i18n.getMessage("contextMenuEmpty"),
        enabled: false,
        contexts: ["all"],
      });
    } else {
      for (const [domain, expiry] of active) {
        const until = new Date(expiry).toLocaleString();
        chrome.contextMenus.create({
          id: `dg-ignored-${domain}`,
          parentId: "dg-root",
          title: `${domain} — until ${until}`,
          contexts: ["all"],
        });
      }
    }
  } catch (e) {
    console.warn("[YoungDomainGuard] contextMenu rebuild failed:", e);
  }
}

rebuildContextMenu();

function notifyLinkCheck(titleKey: string, messageKey: string, iconPrefix: string, substitutions?: string[]): void {
  if (!chrome.notifications) return;
  chrome.notifications.create({
    type: "basic",
    iconUrl: chrome.runtime.getURL(`icons/icon-${iconPrefix}-128.png`),
    title: chrome.i18n.getMessage(titleKey),
    message: chrome.i18n.getMessage(messageKey, substitutions),
    priority: iconPrefix === "danger" ? 2 : 0,
  });
}

async function checkLinkFromContextMenu(linkUrl: string): Promise<void> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(linkUrl);
  } catch {
    return;
  }

  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    return;
  }

  const domain = domainToCheck(parsedUrl.hostname);

  if (!domain) {
    notifyLinkCheck("linkCheckSafeTitle", "linkCheckSafeMessage", "safe", [parsedUrl.hostname]);
    return;
  }

  const result = await checkDomain(domain);

  if (result.status === "danger") {
    notifyLinkCheck("linkCheckDangerTitle", "linkCheckDangerMessage", "danger", [domain, String(result.ageDays)]);
  } else if (result.status === "safe") {
    notifyLinkCheck("linkCheckSafeTitle", "linkCheckSafeMessage", "safe", [domain]);
  } else {
    notifyLinkCheck("linkCheckUnknownTitle", "linkCheckUnknownMessage", "default", [domain]);
  }
}

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener((info) => {
    if (info.menuItemId === "dg-check-link" && info.linkUrl) {
      checkLinkFromContextMenu(info.linkUrl);
    }
  });
}

async function getThreshold(): Promise<number> {
  try {
    const data = await chrome.storage.local.get("thresholdDays");
    return (data.thresholdDays as number) || DEFAULT_THRESHOLD_DAYS;
  } catch {
    return DEFAULT_THRESHOLD_DAYS;
  }
}

function iconPaths(prefix: string): Record<number, string> {
  return Object.fromEntries(
    [16, 32, 48, 128].map((s) => [s, chrome.runtime.getURL(`icons/icon-${prefix}-${s}.png`)])
  );
}

function updateBadge(tabId: number, result: Pick<DomainCheckResult, "status">): void {
  const api = chrome.action;

  if (result.status === "danger" || result.status === "ignored") {
    api.setBadgeText({ text: "\u26a0", tabId });
    api.setBadgeBackgroundColor({ color: "#EF4444", tabId });
    api.setIcon({ path: iconPaths("danger"), tabId });
  } else if (result.status === "safe") {
    api.setBadgeText({ text: "\u2713", tabId });
    api.setBadgeBackgroundColor({ color: "#22C55E", tabId });
    api.setIcon({ path: iconPaths("safe"), tabId });
  } else {
    api.setBadgeText({ text: "?", tabId });
    api.setBadgeBackgroundColor({ color: "#94A3B8", tabId });
    api.setIcon({ path: iconPaths("default"), tabId });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "CHECK_DOMAIN") {
    const url = msg.url as string;
    const tabId = sender.tab?.id;

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      sendResponse({ status: "unknown" });
      return true;
    }

    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      sendResponse({ status: "unknown" });
      return true;
    }

    const domain = domainToCheck(parsedUrl.hostname);

    if (!domain) {
      if (tabId) updateBadge(tabId, { status: "safe" });
      sendResponse({ status: "safe" });
      return true;
    }

    if (tabId) {
      chrome.action.setBadgeText({ text: "\u2026", tabId });
      chrome.action.setBadgeBackgroundColor({ color: "#94A3B8", tabId });
    }

    isIgnored(domain).then((ignored) => {
      if (ignored) {
        if (tabId) updateBadge(tabId, { status: "ignored" });
        sendResponse({ status: "ignored" });
        return;
      }
      checkDomain(domain).then((result) => {
        if (tabId) updateBadge(tabId, result);
        sendResponse({
          status: result.status,
          data: (result.status === "danger" || result.status === "unknown") ? result : undefined,
        });
      });
    });

    return true;
  }

  if (msg.type === "IGNORE_DOMAIN") {
    ignoreDomain(msg.domain as string).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "UNIGNORE_DOMAIN") {
    getIgnoredDomains().then(async (ignored) => {
      delete ignored[msg.domain as string];
      await chrome.storage.local.set({ ignoredDomains: ignored });
      rebuildContextMenu();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "GET_IGNORED_DOMAINS") {
    getIgnoredDomains().then((ignored) => {
      const active = Object.fromEntries(
        Object.entries(ignored).filter(([, expiry]) => Date.now() < expiry)
      );
      sendResponse(active);
    });
    return true;
  }

  if (msg.type === "GET_DOMAIN_INFO") {
    const hostname = msg.hostname as string;
    if (!hostname) {
      sendResponse({ status: "unknown" });
      return true;
    }
    if (isLocalOrIpHost(hostname)) {
      sendResponse({ status: "local", domain: hostname });
      return true;
    }
    const domain = domainToCheck(hostname);
    if (!domain) {
      sendResponse({ status: "safe", domain: extractRootDomain(hostname), creationDate: null, ageDays: null });
      return true;
    }
    checkDomain(domain).then((result) => {
      sendResponse(result);
    });
    return true;
  }

  if (msg.type === "GET_THRESHOLD") {
    getThreshold().then((t) => sendResponse({ thresholdDays: t }));
    return true;
  }

  if (msg.type === "SET_THRESHOLD") {
    chrome.storage.local.set({ thresholdDays: msg.value }).then(() => {
      cache.clear();
      sendResponse({ ok: true });
    });
    return true;
  }
});
