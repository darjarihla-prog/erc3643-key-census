#!/usr/bin/env node
// Recount. Usage:
//   node check.mjs                                  recount the data without a network (exit 0 green, 1 red)
//   node check.mjs --selftest                       plant errors in a copy and require every one to be caught
//   node check.mjs --verify-chain [--sample 200] [--strict]   re-measure a deterministic sample from the chains (type and controller)
//   node check.mjs --verify-agents [--sample 300] [--strict]   ask each token contract itself isAgent(address) for a deterministic sample of listed agents
//   node check.mjs --compare <tokens.json>          compare data/tokens.json with a full recount you made yourself
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkAll, discarded, NUMBERS_RE, SUMMARY_RE } from "./lib/validate.mjs";
import { summarize, headline, readableText } from "./lib/summary.mjs";
import { chartSvg } from "./lib/chart.mjs";
import { csvText } from "./lib/csv.mjs";
import { compareRows, verifyVerdict } from "./lib/compare.mjs";
import { runCensus, DEFAULT_RPC } from "./census.mjs";
import { makeChain } from "./lib/chain.mjs";
import { decBool } from "./lib/abi.mjs";
import { summarizeAgents, headlineAgents, agentText, rowLevel } from "./lib/agents.mjs";
import { AGENT_NUMBERS_RE, AGENT_SUMMARY_RE, AGENT_FINGERPRINT_RE } from "./lib/validate-agents.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const IS_AGENT = "0x1ffbb064"; // selector of isAgent(address)
const FILES = ["data/tokens.json", "data/summary.json", "data/SHA256SUMS", "data/discovery.json", "data/tokens.csv", "data/agents.json", "data/agents-summary.json", "history/series.csv", "history/latest.json", "README.md", "assets/key-control.svg"];

/** The mutation matrix: change, remove, add, duplicate, swap, empty, truncate, variant. */
export function mutations(baseTokens) {
  const edit = (fn) => (f) => { const rows = JSON.parse(baseTokens); fn(rows); f["data/tokens.json"] = JSON.stringify(rows, null, 1) + "\n"; };
  const find = (rows, fn) => rows.findIndex(fn);
  return [
    ["fake id (invalid address)", edit((r) => { r[r.length - 1].token = "0x123"; })],
    ["flipped statement (type changed)", edit((r) => { r[find(r, (x) => x.type === "account_direct")].type = "safe_multisig"; })],
    ["omission (one row removed from a non-empty list)", edit((r) => { r.splice(Math.floor(r.length / 2), 1); })],
    ["duplicate (row repeated)", edit((r) => { r.push(JSON.parse(JSON.stringify(r[0]))); })],
    ["emptied (empty list)", (f) => { f["data/tokens.json"] = "[]\n"; }],
    ["truncated (half of the json)", (f) => { f["data/tokens.json"] = f["data/tokens.json"].slice(0, Math.floor(f["data/tokens.json"].length / 2)); }],
    ["swapped (owner and controller)", edit((r) => { const i = find(r, (x) => x.type === "account_via_contract"); if (i >= 0) { const x = r[i]; [x.owner, x.controller] = [x.controller, x.owner]; } else r[0].owner = r[1].token; })],
    ["variant (upper-case address)", edit((r) => { r[0].token = "0x" + r[0].token.slice(2).toUpperCase(); })],
    ["added (new row, summary not updated)", edit((r) => { const x = JSON.parse(JSON.stringify(r[0])); x.token = "0x" + "ab".repeat(20); r.push(x); })],
    ["invalid type", edit((r) => { r[0].type = "secret"; })],
    ["owner missing on account_direct", edit((r) => { r[find(r, (x) => x.type === "account_direct")].owner = null; })],
    ["unknown network", edit((r) => { r[0].net = "solana"; })],
    ["active flag flipped", edit((r) => { r[find(r, (x) => x.active === true)].active = false; })],
    ["supply changed (active no longer follows)", edit((r) => { r[find(r, (x) => x.active === true)].supply = "0"; })],
    ["invalid factory address", edit((r) => { r[0].factory = "not-an-address"; })],
    ["e7702 true on non-account", edit((r) => { r[find(r, (x) => x.type === "safe_multisig")].e7702 = true; })],
    ["paused is a string", edit((r) => { r[find(r, (x) => x.active === true)].paused = "true"; })],
    ["duplicate address in chain", edit((r) => { const x = r[find(r, (t) => t.type === "account_via_contract")]; x.chain = [x.owner, x.owner, x.controller]; })],
    ["non-null detail on account_direct", edit((r) => { r[find(r, (x) => x.type === "account_direct")].detail = { threshold: 2, n: 3 }; })],
    ["summary.json measured.unique tampered", (f) => { const s = JSON.parse(f["data/summary.json"]); s.measured.unique = 999999; f["data/summary.json"] = JSON.stringify(s, null, 1) + "\n"; }],
    ["discovery.json events tampered", (f) => { const d = JSON.parse(f["data/discovery.json"]); d.nets.polygon.events = 999999; f["data/discovery.json"] = JSON.stringify(d, null, 1) + "\n"; }],
    ["discovery.json topic0 tampered", (f) => { const d = JSON.parse(f["data/discovery.json"]); d.topic0 = "0x" + "00".repeat(32); f["data/discovery.json"] = JSON.stringify(d, null, 1) + "\n"; }],
    ["history/latest.json active flags all cleared", (f) => { const l = JSON.parse(f["history/latest.json"]); for (const x of l) x.active = false; f["history/latest.json"] = JSON.stringify(l, null, 1) + "\n"; }],
    ["history/series.csv last row percentages flipped", (f) => { const lines = f["history/series.csv"].trim().split("\n"); const p = lines[lines.length - 1].split(","); p[5] = "0"; p[6] = "100"; lines[lines.length - 1] = p.join(","); f["history/series.csv"] = lines.join("\n") + "\n"; }],
    ["number changed in summary.json", (f) => { const s = JSON.parse(f["data/summary.json"]); s.summary.tokens += 1; f["data/summary.json"] = JSON.stringify(s, null, 1) + "\n"; }],
    ["number changed in the README", (f) => { f["README.md"] = f["README.md"].replace(/"single_key_pct_all":[0-9.]+/, '"single_key_pct_all":50'); }],
    ["discarded count changed in the README", (f) => { f["README.md"] = f["README.md"].replace(/"transport_failures":\d+/, '"transport_failures":99'); }],
    ["sentence changed in the README", (f) => { f["README.md"] = f["README.md"].replace(/Of \d+ token issuances/, "Of 1 token issuances"); }],
    ["measurement block changed in the README", (f) => { f["README.md"] = f["README.md"].replace(/at Polygon block \d+/, "at Polygon block 1"); }],
    ["number changed in the chart", (f) => { f["assets/key-control.svg"] = f["assets/key-control.svg"].replace(/(\d+(?:\.\d)?)% single key/, "10% single key"); }],
    ["chart file missing", (f) => { f["assets/key-control.svg"] = null; }],
    ["token count changed in discovery.json", (f) => { const d = JSON.parse(f["data/discovery.json"]); d.nets.polygon.unique_tokens += 1; f["data/discovery.json"] = JSON.stringify(d, null, 1) + "\n"; }],
    ["factory count changed in discovery.json", (f) => { const d = JSON.parse(f["data/discovery.json"]); d.nets.ethereum.distinct_factories += 1; f["data/discovery.json"] = JSON.stringify(d, null, 1) + "\n"; }],
    ["discovery.json missing", (f) => { f["data/discovery.json"] = null; }],
    ["value changed in tokens.csv", (f) => { f["data/tokens.csv"] = f["data/tokens.csv"].replace(/,(account_direct|account_via_contract),/, ",safe_multisig,"); }],
    ["tokens.csv missing", (f) => { f["data/tokens.csv"] = null; }],
    ["series.csv: tokens fell", (f) => { const l = f["history/series.csv"].trimEnd().split("\n"); const c = l[l.length - 1].split(","); c[0] = "2099-01-01"; c[3] = String(Number(c[3]) - 1); c[4] = String(Math.min(Number(c[4]), Number(c[3]))); f["history/series.csv"] = f["history/series.csv"].trimEnd() + "\n" + c.join(",") + "\n"; const x = JSON.parse(f["history/latest.json"]); x.pop(); f["history/latest.json"] = JSON.stringify(x); }],
    ["series.csv: date does not move forward", (f) => { const l = f["history/series.csv"].trimEnd().split("\n"); f["history/series.csv"] = f["history/series.csv"].trimEnd() + "\n" + l[l.length - 1] + "\n"; }],
    ["series.csv: token count differs from latest.json", (f) => { const l = f["history/series.csv"].trimEnd().split("\n"); const c = l[l.length - 1].split(","); c[3] = String(Number(c[3]) + 1); l[l.length - 1] = c.join(","); f["his
