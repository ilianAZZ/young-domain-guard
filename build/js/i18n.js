"use strict";
document.querySelectorAll('[data-i18n]').forEach(el => {
    const msg = chrome.i18n.getMessage(el.getAttribute('data-i18n'));
    if (msg)
        el.textContent = msg;
});
const footerEl = document.getElementById('footer');
const footerMsg = chrome.i18n.getMessage('footerText', ['<a href="https://rdap.org" target="_blank">RDAP</a>']);
if (footerEl && footerMsg)
    footerEl.innerHTML = footerMsg;
