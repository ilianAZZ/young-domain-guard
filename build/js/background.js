"use strict";
const DEFAULT_THRESHOLD_DAYS = 30;
const CACHE_TTL_MS = 1000 * 60 * 60 * 4; // 4 hours
const RDAP_TIMEOUT_MS = 8000;
const IGNORE_DURATION_MS = 1000 * 60 * 60 * 24; // 24 hours
const cache = new Map();
function extractRootDomain(hostname) {
    const parts = hostname.replace(/^www\./, "").split(".");
    if (parts.length <= 2)
        return parts.join(".");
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
function daysSince(dateStr) {
    const created = new Date(dateStr);
    const now = new Date();
    return Math.floor((now.getTime() - created.getTime()) / (1000 * 60 * 60 * 24));
}
function isSkippableDomain(domain) {
    const skip = [
        "localhost", "127.0.0.1", "0.0.0.0",
        "google.com", "google.fr", "youtube.com", "facebook.com",
        "twitter.com", "x.com", "github.com", "wikipedia.org",
        "amazon.com", "amazon.fr", "microsoft.com", "apple.com",
        "linkedin.com", "reddit.com", "instagram.com", "whatsapp.com",
        "netflix.com", "discord.com", "cloudflare.com", "mozilla.org",
        "tiktok.com", "snapchat.com", "paypal.com", "adobe.com",
    ];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(domain)) {
        return true;
    }
    if (skip.includes(domain)) {
        return true;
    }
    if (domain.startsWith("chrome://")) {
        return true;
    }
    if (domain.startsWith("brave://")) {
        return true;
    }
    if (domain.startsWith("data:")) {
        return true;
    }
    if (domain.startsWith("blob:")) {
        return true;
    }
    return false;
}
async function fetchRDAPCreationDate(domain) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), RDAP_TIMEOUT_MS);
    try {
        const res = await fetch(`https://rdap.org/domain/${domain}`, {
            signal: controller.signal,
            redirect: "follow",
            headers: { Accept: "application/rdap+json, application/json" },
        });
        clearTimeout(timeout);
        if (!res.ok) {
            console.warn(`[YoungDomainGuard] RDAP returned ${res.status} for ${domain}`);
            return null;
        }
        const data = await res.json();
        if (data.events && Array.isArray(data.events)) {
            const registration = data.events.find((e) => e.eventAction === "registration");
            if (registration && registration.eventDate) {
                return registration.eventDate;
            }
        }
        console.warn(`[YoungDomainGuard] No registration event found for ${domain}`);
        return null;
    }
    catch (err) {
        clearTimeout(timeout);
        if (err instanceof Error && err.name === "AbortError") {
            console.warn(`[YoungDomainGuard] RDAP timeout for ${domain}`);
        }
        else if (err instanceof Error) {
            console.warn(`[YoungDomainGuard] RDAP error for ${domain}:`, err.message);
        }
        return null;
    }
}
async function checkDomain(domain) {
    const cached = cache.get(domain);
    if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
        return cached;
    }
    const creationDate = await fetchRDAPCreationDate(domain);
    let result;
    if (creationDate) {
        const age = daysSince(creationDate);
        const thresholdDays = await getThreshold();
        const isRecent = age <= thresholdDays;
        result = {
            domain,
            creationDate,
            ageDays: age,
            isRecent,
            status: isRecent ? "danger" : "safe",
            checkedAt: Date.now(),
        };
    }
    else {
        result = {
            domain,
            creationDate: null,
            ageDays: null,
            isRecent: false,
            status: "unknown",
            checkedAt: Date.now(),
        };
    }
    cache.set(domain, result);
    return result;
}
async function getIgnoredDomains() {
    try {
        const data = await chrome.storage.local.get("ignoredDomains");
        return data.ignoredDomains || {};
    }
    catch {
        return {};
    }
}
async function isIgnored(domain) {
    const ignored = await getIgnoredDomains();
    const expiry = ignored[domain];
    if (!expiry)
        return false;
    if (Date.now() > expiry) {
        delete ignored[domain];
        await chrome.storage.local.set({ ignoredDomains: ignored });
        return false;
    }
    return true;
}
async function ignoreDomain(domain) {
    const ignored = await getIgnoredDomains();
    ignored[domain] = Date.now() + IGNORE_DURATION_MS;
    await chrome.storage.local.set({ ignoredDomains: ignored });
    rebuildContextMenu();
}
async function rebuildContextMenu() {
    if (!chrome.contextMenus)
        return;
    try {
        await chrome.contextMenus.removeAll();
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
        }
        else {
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
    }
    catch (e) {
        console.warn("[YoungDomainGuard] contextMenu rebuild failed:", e);
    }
}
rebuildContextMenu();
async function getThreshold() {
    try {
        const data = await chrome.storage.local.get("thresholdDays");
        return data.thresholdDays || DEFAULT_THRESHOLD_DAYS;
    }
    catch {
        return DEFAULT_THRESHOLD_DAYS;
    }
}
function updateBadge(tabId, result) {
    const api = chrome.action;
    if (result.status === "danger" || result.status === "ignored") {
        api.setBadgeText({ text: "\u26a0", tabId });
        api.setBadgeBackgroundColor({ color: "#EF4444", tabId });
        api.setIcon({
            path: {
                16: "icons/icon-danger-16.png",
                32: "icons/icon-danger-32.png",
                48: "icons/icon-danger-48.png",
                128: "icons/icon-danger-128.png",
            },
            tabId,
        });
    }
    else if (result.status === "safe") {
        api.setBadgeText({ text: "\u2713", tabId });
        api.setBadgeBackgroundColor({ color: "#22C55E", tabId });
        api.setIcon({
            path: {
                16: "icons/icon-safe-16.png",
                32: "icons/icon-safe-32.png",
                48: "icons/icon-safe-48.png",
                128: "icons/icon-safe-128.png",
            },
            tabId,
        });
    }
    else {
        api.setBadgeText({ text: "?", tabId });
        api.setBadgeBackgroundColor({ color: "#94A3B8", tabId });
        api.setIcon({
            path: {
                16: "icons/icon-default-16.png",
                32: "icons/icon-default-32.png",
                48: "icons/icon-default-48.png",
                128: "icons/icon-default-128.png",
            },
            tabId,
        });
    }
}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "CHECK_DOMAIN") {
        const url = msg.url;
        const tabId = sender.tab?.id;
        let parsedUrl;
        try {
            parsedUrl = new URL(url);
        }
        catch {
            sendResponse({ status: "unknown" });
            return true;
        }
        if (!["http:", "https:"].includes(parsedUrl.protocol)) {
            sendResponse({ status: "unknown" });
            return true;
        }
        const domain = extractRootDomain(parsedUrl.hostname);
        if (isSkippableDomain(domain)) {
            if (tabId)
                updateBadge(tabId, { status: "safe" });
            sendResponse({ status: "safe" });
            return true;
        }
        if (tabId) {
            chrome.action.setBadgeText({ text: "\u2026", tabId });
            chrome.action.setBadgeBackgroundColor({ color: "#94A3B8", tabId });
        }
        isIgnored(domain).then((ignored) => {
            if (ignored) {
                if (tabId)
                    updateBadge(tabId, { status: "ignored" });
                sendResponse({ status: "ignored" });
                return;
            }
            checkDomain(domain).then((result) => {
                if (tabId)
                    updateBadge(tabId, result);
                sendResponse({
                    status: result.status,
                    data: result.status === "danger" ? result : undefined,
                });
            });
        });
        return true;
    }
    if (msg.type === "IGNORE_DOMAIN") {
        ignoreDomain(msg.domain).then(() => sendResponse({ ok: true }));
        return true;
    }
    if (msg.type === "UNIGNORE_DOMAIN") {
        getIgnoredDomains().then(async (ignored) => {
            delete ignored[msg.domain];
            await chrome.storage.local.set({ ignoredDomains: ignored });
            rebuildContextMenu();
            sendResponse({ ok: true });
        });
        return true;
    }
    if (msg.type === "GET_IGNORED_DOMAINS") {
        getIgnoredDomains().then((ignored) => {
            const active = Object.fromEntries(Object.entries(ignored).filter(([, expiry]) => Date.now() < expiry));
            sendResponse(active);
        });
        return true;
    }
    if (msg.type === "GET_DOMAIN_INFO") {
        const domain = msg.domain;
        if (!domain) {
            sendResponse({ status: "unknown" });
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
