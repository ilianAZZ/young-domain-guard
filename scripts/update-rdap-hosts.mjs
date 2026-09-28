#!/usr/bin/env node
// Regenerates the host_permissions list in build/manifest.json from IANA's
// official RDAP bootstrap registry (the same data rdap.org uses to redirect
// domain lookups to the authoritative registry RDAP server).
//
// Re-run this before each release so newly added TLDs / changed RDAP
// endpoints don't silently break domain checks again:
//   node scripts/update-rdap-hosts.mjs

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const IANA_BOOTSTRAP_URL = "https://data.iana.org/rdap/dns.json";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(__dirname, "..", "build", "manifest.json");

const res = await fetch(IANA_BOOTSTRAP_URL);
if (!res.ok) {
  throw new Error(`Failed to fetch IANA RDAP bootstrap registry: ${res.status}`);
}
const bootstrap = await res.json();

const hosts = new Set();
for (const [, urls] of bootstrap.services) {
  for (const url of urls) {
    hosts.add(new URL(url).hostname.toLowerCase());
  }
}

const hostPermissions = [
  "https://rdap.org/*",
  "https://*.rdap.org/*",
  "https://data.iana.org/*",
  ...[...hosts].sort().map((h) => `https://${h}/*`),
];

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.host_permissions = hostPermissions;

writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

console.log(
  `Updated ${manifestPath} with ${hostPermissions.length} host_permissions ` +
    `(${hosts.size} RDAP registry hosts from IANA bootstrap v${bootstrap.version}, published ${bootstrap.publication}).`
);
