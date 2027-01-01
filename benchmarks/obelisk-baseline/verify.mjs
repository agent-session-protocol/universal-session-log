#!/usr/bin/env node

import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const manifest = JSON.parse(readFileSync(join(here, "baseline.json"), "utf8"));
const product = JSON.parse(readFileSync(join(here, "product-baseline.json"), "utf8"));
const upstream = JSON.parse(readFileSync(join(here, "../i0/upstream-watch.json"), "utf8"));
const errors = [];
const statuses = new Set(["delivered", "specified", "planned"]);
const expectedProviders = ["claude", "codex", "deepseek", "kimi", "pi"];
const expectedScenarios = [
  "archive", "delete", "main-thread", "partial-write", "subagent", "summary",
  "tool-call-and-result", "truncate-or-replace", "undo-or-clear",
];

if (manifest.schemaVersion !== "sesdb.obelisk-baseline/v1") errors.push("unexpected schemaVersion");
if (manifest.baseline?.revision !== "f25666800cda53d78b4304bcd793b6e65a5aad21") errors.push("pinned Obelisk revision moved");
if (manifest.baseline?.licenseBoundary !== "clean-room-behavior-only") errors.push("clean-room boundary is missing");
if (manifest.gate?.status !== "passed") errors.push("the accepted I0 gate was rewritten");

const productRevision = "87f2e4b3c5d4f42a3fcb3a68e9b65da373ff4db4";
if (product.schemaVersion !== "sesdb.obelisk-product-baseline/v1") errors.push("unexpected product baseline schemaVersion");
if (product.legacyBaseline?.revision !== manifest.baseline?.revision) errors.push("product baseline does not retain I0");
if (product.productBaseline?.revision !== productRevision) errors.push("pinned product revision moved");
if (product.productBaseline?.licenseBoundary !== "clean-room-black-box-behavior-only") errors.push("product clean-room boundary is missing");
if (product.gate?.status !== "in-progress") errors.push("Product Parity cannot pass before its release journey");
if (!(product.gate?.missing?.length > 0)) errors.push("Product Parity has no declared missing requirements");
for (const journey of product.journeys ?? []) {
  for (const side of ["obelisk", "sesdb"]) {
    if (!new Set(product.statusVocabulary ?? []).has(journey[side])) errors.push(`${journey.id}.${side} has an invalid product status`);
  }
  if (journey.sesdb === "delivered" && !(journey.evidence?.length > 0)) errors.push(`${journey.id} is delivered without product evidence`);
  for (const path of journey.evidence ?? []) {
    try {
      if (!statSync(join(repo, path)).isFile()) errors.push(`${journey.id} product evidence is not a file: ${path}`);
    } catch {
      errors.push(`${journey.id} product evidence is missing: ${path}`);
    }
  }
}

if (upstream.schemaVersion !== "sesdb.upstream-watch/v2") errors.push("unexpected upstream-watch schemaVersion");
if (upstream.frozenBaseline !== manifest.baseline?.revision) errors.push("upstream-watch moved I0");
if (upstream.productFrozenBaseline !== productRevision) errors.push("upstream-watch moved Product Parity");
if (upstream.movesBaseline !== false) errors.push("upstream-watch may not move acceptance baselines");
const trackedUpstream = new Set((upstream.observations ?? []).map(item => item.id));
for (const issue of [132, 105, 104, 96, 94, 87, 86, 76]) {
  if (!trackedUpstream.has(`obelisk-${issue}`)) errors.push(`upstream-watch does not track Obelisk #${issue}`);
}

const providers = (manifest.providers ?? []).map(provider => provider.id).sort();
if (JSON.stringify(providers) !== JSON.stringify(expectedProviders)) errors.push("the five-provider parity set changed");
for (const provider of manifest.providers ?? []) {
  for (const field of ["obelisk", "sesdbAdapter", "sesdbConversion"]) {
    if (!statuses.has(provider[field])) errors.push(`${provider.id}.${field} has an invalid status`);
  }
}

const scenarios = [...(manifest.corpusScenarios ?? [])].sort();
if (JSON.stringify(scenarios) !== JSON.stringify(expectedScenarios)) errors.push("required corpus scenario coverage changed");

const journeyIds = new Set();
for (const journey of manifest.journeys ?? []) {
  if (journeyIds.has(journey.id)) errors.push(`duplicate journey: ${journey.id}`);
  journeyIds.add(journey.id);
  for (const side of ["obelisk", "sesdb"]) {
    if (!statuses.has(journey[side])) errors.push(`${journey.id}.${side} has an invalid status`);
  }
  if (journey.sesdb === "delivered" && !(journey.evidence?.length > 0)) {
    errors.push(`${journey.id} is delivered without local evidence`);
  }
  for (const path of journey.evidence ?? []) {
    try {
      if (!statSync(join(repo, path)).isFile()) errors.push(`${journey.id} evidence is not a file: ${path}`);
    } catch {
      errors.push(`${journey.id} evidence is missing: ${path}`);
    }
  }
}

if (!manifest.gate?.status || !["in-progress", "passed"].includes(manifest.gate.status)) errors.push("invalid I0 gate status");
if (manifest.gate?.status === "passed" && manifest.gate.missing?.length) errors.push("I0 cannot pass with missing requirements");

if (errors.length) {
  console.error(`Obelisk baseline verification failed (${errors.length}):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(`Obelisk baselines are pinned; I0: ${manifest.gate.status}; Product Parity: ${product.gate.status}`);
