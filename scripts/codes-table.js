#!/usr/bin/env node
// Checks codes.json and vector/allowed.csv, then prints the README's events and error-code tables.
// Usage: npm run codes-table   (exits 1 and prints the problems if either file has a mistake)
import fs from "node:fs";

const root = new URL("../", import.meta.url);
const { ranges, codes } = JSON.parse(fs.readFileSync(new URL("codes.json", root), "utf8"));

// allowed.csv: service,field,value. Values never contain commas, quotes or spaces.
const allowed = new Map(); // service -> { route: [], event: [] }
const rows = fs.readFileSync(new URL("vector/allowed.csv", root), "utf8").trim().split(/\r?\n/);
const problems = [];
if (rows.shift() !== "service,field,value") problems.push("allowed.csv: the header must be service,field,value");
const seen = new Set();
for (const row of rows) {
    const [service, field, value, extra] = row.split(",");
    if (extra !== undefined || !value || /["\s]/.test(row)) problems.push(`allowed.csv: bad row "${row}"`);
    else if (!/^[a-z][a-z0-9-]{0,31}$/.test(service)) problems.push(`allowed.csv: bad service "${service}"`);
    else if (field !== "route" && field !== "event") problems.push(`allowed.csv: field must be route or event: "${row}"`);
    else if (seen.has(row)) problems.push(`allowed.csv: duplicate row "${row}" (Vector would reject that value)`);
    else {
        seen.add(row);
        if (!allowed.has(service)) allowed.set(service, { route: [], event: [] });
        allowed.get(service)[field].push(value);
    }
}

// codes.json: whole numbers 100-255, warn or error only, and every service/route/event it names exists.
for (const [key, c] of Object.entries(codes)) {
    const code = Number(key);
    const at = `codes.json ${key}`;
    if (!Number.isInteger(code) || code < 100 || code > 255) problems.push(`${at}: codes run from 100 to 255`);
    if (c.level !== "warn" && c.level !== "error") problems.push(`${at}: level must be warn or error`);
    if (c.type !== "http" && c.type !== "srv") problems.push(`${at}: type must be http or srv`);
    if (!c.title) problems.push(`${at}: needs a title`);
    if (c.type === "http" && !(c.status?.length > 0)) problems.push(`${at}: an http code lists its status`);
    if (c.type === "srv" && !(c.events?.length > 0)) problems.push(`${at}: an srv code lists its events`);
    const svcs = (c.services ?? []).map((s) => allowed.get(s));
    (c.services ?? []).forEach((s, i) => { if (!svcs[i]) problems.push(`${at}: service "${s}" has no rows in allowed.csv`); });
    // A code shared by several services may name events or routes of any one of them.
    for (const r of c.routes ?? []) if (!svcs.some((a) => a?.route.includes(r))) problems.push(`${at}: "${r}" is not a route of ${c.services.join(" or ")}`);
    for (const e of c.events ?? []) if (!svcs.some((a) => a?.event.includes(e))) problems.push(`${at}: "${e}" is not an event of ${c.services.join(" or ")}`);
}
if (problems.length) {
    process.stderr.write(`${problems.join("\n")}\n`);
    process.exit(1);
}

const lines = ["## Events", "", "| Service | Events |", "|---|---|"];
for (const [service, a] of allowed) if (a.event.length) lines.push(`| ${service} | ${a.event.map((e) => `\`${e}\``).join(", ")} |`);
lines.push("", "## Error codes", "");
for (const range of ranges) {
    const inRange = Object.entries(codes).map(([k, c]) => [Number(k), c]).filter(([k]) => k >= range.from && k <= range.to).sort(([a], [b]) => a - b);
    lines.push(`### ${range.from}–${range.to} · ${range.name}`, "");
    if (inRange.length === 0) {
        lines.push("No codes assigned yet.", "");
        continue;
    }
    lines.push("| Code | Level | Service | What | Meaning |", "|---|---|---|---|---|");
    for (const [code, c] of inRange) lines.push(`| ${code} | ${c.level} | ${c.services.join(", ")} | ${where(c)} | ${c.title} |`);
    lines.push("");
}
process.stdout.write(lines.join("\n"));

function where(c) {
    if (c.type === "srv") return `event ${c.events.map((e) => `\`${e}\``).join(", ")}`;
    const status = c.status.join("/");
    if (!c.routes) return `HTTP ${status}, any route`;
    const methods = c.methods ? `${c.methods.join("/")} ` : "";
    return `HTTP ${status}, ${c.routes.map((r) => `\`${methods}${r}\``).join(", ")}`;
}
