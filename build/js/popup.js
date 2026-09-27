"use strict";
const msg = chrome.i18n.getMessage;
const dateLocale = chrome.i18n.getUILanguage();
document.addEventListener("DOMContentLoaded", async () => {
    const statusCard = document.getElementById("status");
    const domainEl = document.getElementById("domain-name");
    const thresholdInput = document.getElementById("threshold");
    chrome.runtime.sendMessage({ type: "GET_THRESHOLD" }, (res) => {
        if (res && res.thresholdDays) {
            thresholdInput.value = res.thresholdDays;
        }
    });
    let saveTimeout;
    thresholdInput.addEventListener("input", () => {
        clearTimeout(saveTimeout);
        saveTimeout = setTimeout(() => {
            const val = parseInt(thresholdInput.value, 10);
            if (val >= 1 && val <= 365) {
                chrome.runtime.sendMessage({ type: "SET_THRESHOLD", value: val });
            }
        }, 500);
    });
    try {
        const [tab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
        });
        if (!tab || !tab.url) {
            showUnknown(msg("noActiveTab"));
            return;
        }
        let url;
        try {
            url = new URL(tab.url);
        }
        catch {
            showUnknown(msg("invalidUrl"));
            return;
        }
        if (!["http:", "https:"].includes(url.protocol)) {
            showUnknown(msg("browserInternalPage"));
            domainEl.textContent = url.protocol.replace(":", "");
            return;
        }
        domainEl.textContent = url.hostname.replace(/^www\./, "");
        chrome.runtime.sendMessage({ type: "GET_DOMAIN_INFO", hostname: url.hostname }, (result) => {
            if (!result) {
                showUnknown(msg("verificationError"));
                return;
            }
            if (result.domain)
                domainEl.textContent = result.domain;
            renderResult(result);
        });
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        showUnknown(msg("errorPrefix", [message]));
    }
    function renderResult(result) {
        statusCard.className = "status-card " + result.status;
        if (result.status === "danger") {
            const created = new Date(result.creationDate).toLocaleDateString(dateLocale, { year: "numeric", month: "short", day: "numeric" });
            statusCard.innerHTML = `
        <div class="status-label">${msg("recentDomainDetected")}</div>
        <div class="status-domain">${result.domain}</div>
        <div class="status-details">
          <div class="detail-row">
            <span class="label">${msg("age")}</span>
            <span class="age-badge">🔴 ${formatAge(result.ageDays)}</span>
          </div>
          <div class="detail-row">
            <span class="label">${msg("registeredOn")}</span>
            <span class="value">${created}</span>
          </div>
        </div>
      `;
        }
        else if (result.status === "safe") {
            const ageText = formatAge(result.ageDays);
            const created = result.creationDate
                ? new Date(result.creationDate).toLocaleDateString(dateLocale, {
                    year: "numeric",
                    month: "short",
                    day: "numeric",
                })
                : "\u2014";
            statusCard.innerHTML = `
        <div class="status-label">${msg("domainVerified")}</div>
        <div class="status-domain">${result.domain}</div>
        <div class="status-details">
          <div class="detail-row">
            <span class="label">${msg("age")}</span>
            <span class="age-badge">🟢 ${ageText}</span>
          </div>
          <div class="detail-row">
            <span class="label">${msg("registeredOn")}</span>
            <span class="value">${created}</span>
          </div>
        </div>
      `;
        }
        else if (result.status === "local") {
            showUnknown(msg("localAddress"));
        }
        else if (result.reason === "unavailable") {
            showUnknown(msg("registryUnavailable"));
        }
        else {
            showUnknown(msg("cannotVerify"));
        }
    }
    function showUnknown(message) {
        statusCard.className = "status-card unknown";
        statusCard.innerHTML = `
      <div class="status-label">${msg("unknownStatus")}</div>
      <div class="status-domain">${domainEl.textContent || "\u2014"}</div>
      <div class="status-details">
        <div class="detail-row">
          <span class="label">${message}</span>
        </div>
      </div>
    `;
    }
    function formatTimeRemaining(ms) {
        const h = Math.floor(ms / (1000 * 60 * 60));
        const m = Math.floor((ms % (1000 * 60 * 60)) / (1000 * 60));
        if (h > 0)
            return `${h}h ${m}min`;
        return `${m}min`;
    }
    function loadIgnoredSites() {
        const badge = document.getElementById("ignored-badge");
        const list = document.getElementById("ignored-list");
        chrome.runtime.sendMessage({ type: "GET_IGNORED_DOMAINS" }, (ignored) => {
            const entries = Object.entries(ignored || {}).filter(([, expiry]) => Date.now() < expiry);
            badge.textContent = String(entries.length);
            badge.className = entries.length > 0 ? "ignored-badge" : "ignored-badge empty";
            if (entries.length === 0) {
                list.innerHTML = `<div class="ignored-empty">${msg("noAcceptedRisks")}</div>`;
                return;
            }
            list.innerHTML = entries.map(([domain, expiry]) => {
                const remaining = formatTimeRemaining(expiry - Date.now());
                const expiresText = msg("expiresIn", [remaining]);
                return `
          <div class="ignored-item">
            <div class="ignored-info">
              <div class="ignored-domain">${domain}</div>
              <div class="ignored-expires">${expiresText}</div>
            </div>
            <button class="ignored-remove" data-domain="${domain}" title="×">×</button>
          </div>
        `;
            }).join("");
            list.querySelectorAll(".ignored-remove").forEach((btn) => {
                btn.addEventListener("click", () => {
                    const domain = btn.dataset.domain;
                    chrome.runtime.sendMessage({ type: "UNIGNORE_DOMAIN", domain }, () => {
                        loadIgnoredSites();
                    });
                });
            });
        });
    }
    const toggleBtn = document.getElementById("ignored-toggle");
    const ignoredList = document.getElementById("ignored-list");
    const chevron = document.getElementById("ignored-chevron");
    let ignoredOpen = false;
    toggleBtn.addEventListener("click", () => {
        ignoredOpen = !ignoredOpen;
        ignoredList.style.display = ignoredOpen ? "flex" : "none";
        chevron.classList.toggle("open", ignoredOpen);
        if (ignoredOpen)
            loadIgnoredSites();
    });
    loadIgnoredSites();
    function formatAge(days) {
        if (days == null)
            return msg("unknown");
        if (days < 1)
            return msg("today");
        if (days < 30)
            return days === 1 ? msg("dayCount", [String(days)]) : msg("dayCountPlural", [String(days)]);
        if (days < 365) {
            const months = Math.floor(days / 30);
            return months === 1 ? msg("monthCount", [String(months)]) : msg("monthCountPlural", [String(months)]);
        }
        const years = Math.floor(days / 365);
        return years === 1 ? msg("yearCount", [String(years)]) : msg("yearCountPlural", [String(years)]);
    }
});
