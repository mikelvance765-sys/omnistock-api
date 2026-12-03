#!/usr/bin/env node
// Bulk-add products to OmniStock from a JSON list.
//
// Usage:
//   node scripts/bulk-add.mjs items.json
//   cat items.json | node scripts/bulk-add.mjs
//   node scripts/bulk-add.mjs --dry-run items.json
//
// items.json: an array of objects. Required: title, list_price.
// Optional: sku, barcode, category, condition, cost_basis, quantity, ai_copy.
// Example:
//   [
//     { "title": "Suspending Minnow Jerkbait - Green/Silver", "list_price": 12.99,
//       "quantity": 3, "category": "Fishing Lures", "sku": "LURE-001" }
//   ]
//
// Talks to the running OmniStock server (OMNISTOCK_URL, default
// http://localhost:3000). Data lands in Neon, so items added locally are
// already there when the hosted app goes live. Exits non-zero if any item
// fails; items that succeeded stay saved and are listed in the output.

import { readFile } from 'node:fs/promises';

const base = process.env.OMNISTOCK_URL || 'http://localhost:3000';
// If the target server has a password gate (APP_PASSWORD on the host),
// send it as Basic auth. Locally this is normally unset.
const authHeaders = process.env.APP_PASSWORD
  ? { Authorization: `Basic ${Buffer.from(`omnistock:${process.env.APP_PASSWORD}`).toString('base64')}` }
  : {};
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const file = args.find((a) => !a.startsWith('--'));

async function readInput() {
  if (file) return readFile(file, 'utf8');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const raw = await readInput();
let items;
try {
  items = JSON.parse(raw);
} catch (err) {
  console.error(`Input is not valid JSON: ${err.message}`);
  process.exit(2);
}
if (!Array.isArray(items) || items.length === 0) {
  console.error('Input must be a non-empty JSON array of items.');
  process.exit(2);
}

const problems = [];
items.forEach((item, i) => {
  if (!item || typeof item.title !== 'string' || !item.title.trim()) {
    problems.push(`item ${i + 1}: missing title`);
  }
  if (item?.list_price == null || Number.isNaN(Number(item.list_price))) {
    problems.push(`item ${i + 1}: missing or invalid list_price`);
  }
});
if (problems.length) {
  console.error('Nothing was added. Fix these first:\n' + problems.join('\n'));
  process.exit(2);
}

if (dryRun) {
  console.log(`Dry run OK: ${items.length} item(s) valid, nothing sent.`);
  items.forEach((item, i) =>
    console.log(`  ${i + 1}. ${item.title} — $${Number(item.list_price).toFixed(2)} x${item.quantity || 1}`));
  process.exit(0);
}

let added = 0;
const failures = [];
for (const [i, item] of items.entries()) {
  try {
    const res = await fetch(`${base}/api/inventory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        sku: item.sku || null,
        barcode: item.barcode || null,
        title: item.title.trim(),
        category: item.category || null,
        condition: item.condition || 'New',
        cost_basis: Number(item.cost_basis || 0),
        list_price: Number(item.list_price),
        quantity: Number(item.quantity || 1),
        ai_copy: item.ai_copy || {},
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    added += 1;
    console.log(`  ✓ [${data.id}] ${data.title} — $${Number(data.list_price).toFixed(2)} x${data.quantity}`);
  } catch (err) {
    failures.push(`item ${i + 1} (${item.title}): ${err.message}`);
    console.log(`  ✗ ${item.title}: ${err.message}`);
  }
}

try {
  const res = await fetch(`${base}/api/inventory`, { headers: authHeaders });
  const all = await res.json();
  console.log(`Done: ${added}/${items.length} added. Inventory now holds ${all.length} product(s).`);
} catch {
  console.log(`Done: ${added}/${items.length} added. (Could not re-read inventory to verify.)`);
}
process.exit(failures.length ? 1 : 0);
