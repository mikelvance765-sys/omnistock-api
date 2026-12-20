import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
// Neon pulls env vars into .env.local (see `neon deploy` / `neon env pull`).
// dotenv's default only loads .env, so load .env.local first, then .env
// as a fallback. Neither file overrides vars already in the environment.
dotenv.config({ path: '.env.local' });
dotenv.config();
import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { neon } from '@neondatabase/serverless';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Run `npx neon@latest deploy` to pull it into .env.local, or set it in .env');
  process.exit(1);
}

// Password gate. On localhost this app is private by location, but on a
// public host (Render) anyone who finds the URL could otherwise add,
// delete, or sell inventory and burn the Gemini quota. Set APP_PASSWORD
// on the host: the browser then asks for it once (any username works;
// the password is the secret) and remembers it. In production the app
// refuses to start without it, so an open deploy can't happen by
// accident. Locally, with no APP_PASSWORD set, it stays open as before.
const APP_PASSWORD = process.env.APP_PASSWORD || '';
if (!APP_PASSWORD && process.env.NODE_ENV === 'production') {
  console.error('APP_PASSWORD is not set. Refusing to start in production without a password — set APP_PASSWORD in the host environment.');
  process.exit(1);
}
if (!APP_PASSWORD) {
  console.warn('APP_PASSWORD is not set — running open (fine on localhost, never on a public host).');
}

function passwordMatches(candidate) {
  const a = createHash('sha256').update(String(candidate)).digest();
  const b = createHash('sha256').update(APP_PASSWORD).digest();
  return timingSafeEqual(a, b);
}

// Best-effort brute-force throttle: 10 failed logins per address per
// 10 minutes, then 429 until the window passes.
const failedLogins = new Map();
function loginKey(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}
function throttled(req) {
  const rec = failedLogins.get(loginKey(req));
  if (!rec) return false;
  if (Date.now() - rec.firstAt > 10 * 60 * 1000) {
    failedLogins.delete(loginKey(req));
    return false;
  }
  return rec.count >= 10;
}
function noteFailedLogin(req) {
  const key = loginKey(req);
  const rec = failedLogins.get(key);
  if (!rec || Date.now() - rec.firstAt > 10 * 60 * 1000) {
    failedLogins.set(key, { count: 1, firstAt: Date.now() });
  } else {
    rec.count += 1;
  }
}

const app = express();
// No CORS middleware: the UI is same-origin and scripts call server-side,
// so cross-origin browser access is not needed.
app.use(express.json({ limit: '10mb' }));
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});

// Unauthenticated health check for the host (Render healthCheckPath).
app.get('/healthz', (req, res) => res.json({ ok: true }));

if (APP_PASSWORD) {
  app.use((req, res, next) => {
    if (throttled(req)) {
      return res.status(429).json({ error: 'Too many failed logins. Try again in a few minutes.' });
    }
    const header = req.headers.authorization || '';
    const [scheme, encoded] = header.split(' ');
    let ok = false;
    let attempted = false;
    if (scheme === 'Basic' && encoded) {
      attempted = true;
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      const password = decoded.slice(decoded.indexOf(':') + 1);
      ok = passwordMatches(password);
    }
    if (ok) {
      failedLogins.delete(loginKey(req));
      return next();
    }
    // Only count actual password attempts toward the throttle. A first
    // visit (and the favicon/static requests around it) arrives with no
    // Authorization header at all; counting those could lock the owner
    // out before they ever type the password.
    if (attempted) noteFailedLogin(req);
    res.set('WWW-Authenticate', 'Basic realm="OmniStock", charset="UTF-8"');
    return res.status(401).json({ error: 'Password required.' });
  });
}

// Simple web UI for the inventory API (public/index.html)
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/quick-add', (req, res) => res.redirect('/quick-add.html'));

// Initialize Neon HTTP SQL client
const sql = neon(process.env.DATABASE_URL);

// 1. GET /api/inventory — Load all products with their marketplace statuses
app.get('/api/inventory', async (req, res) => {
  try {
    const rows = await sql`
      SELECT 
        p.*,
        COALESCE(
          json_agg(
            json_build_object(
              'platform', ml.platform,
              'status', ml.status,
              'external_listing_id', ml.external_listing_id,
              'listed_price', ml.listed_price,
              'whatnot_show_queue', ml.whatnot_show_queue
            )
          ) FILTER (WHERE ml.id IS NOT NULL),
          '[]'
        ) AS listings
      FROM products p
      LEFT JOIN marketplace_listings ml ON p.id = ml.product_id
      GROUP BY p.id
      ORDER BY p.created_at DESC;
    `;
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. POST /api/inventory — Add a new item (supports barcode/SKU & AI copy)
app.post('/api/inventory', async (req, res) => {
  const { sku, barcode, title, category, condition, cost_basis, list_price, quantity, ai_copy } = req.body;
  try {
    const [product] = await sql`
      INSERT INTO products (sku, barcode, title, category, condition, cost_basis, list_price, quantity, ai_copy)
      VALUES (${sku}, ${barcode || null}, ${title}, ${category}, ${condition || 'New'}, ${cost_basis || 0}, ${list_price}, ${quantity || 1}, ${JSON.stringify(ai_copy || {})})
      RETURNING *;
    `;
    res.status(201).json(product);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 3. PATCH /api/inventory/:id/stock — Quick +/- stock adjustment
app.patch('/api/inventory/:id/stock', async (req, res) => {
  const { id } = req.params;
  const { delta } = req.body; // e.g., +1 or -1
  try {
    const [updated] = await sql`
      UPDATE products
      SET quantity = GREATEST(0, quantity + ${delta}), updated_at = NOW()
      WHERE id = ${id}
      RETURNING *;
    `;
    if (!updated) return res.status(404).json({ error: 'Product not found' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3b. DELETE /api/inventory/:id — Remove a product (listings and sales cascade)
app.delete('/api/inventory/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const [deleted] = await sql`
      DELETE FROM products WHERE id = ${id} RETURNING id, sku, title;
    `;
    if (!deleted) return res.status(404).json({ error: 'Product not found' });
    res.json({ deleted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. POST /api/listings/publish — Publish or update a marketplace listing
app.post('/api/listings/publish', async (req, res) => {
  const { product_id, platform, listed_price, whatnot_show_queue } = req.body;
  try {
    // Phase 3 hook: Replace with real eBay REST API or Whatnot Seller API call
    const externalId = `${platform.toUpperCase()}-${Date.now()}`;

    const [listing] = await sql`
      INSERT INTO marketplace_listings (product_id, platform, external_listing_id, status, listed_price, whatnot_show_queue, last_synced_at)
      VALUES (${product_id}, ${platform}, ${externalId}, 'active', ${listed_price}, ${Boolean(whatnot_show_queue)}, NOW())
      ON CONFLICT (product_id, platform)
      DO UPDATE SET 
        status = 'active',
        listed_price = EXCLUDED.listed_price,
        whatnot_show_queue = EXCLUDED.whatnot_show_queue,
        last_synced_at = NOW()
      RETURNING *;
    `;

    await sql`
      INSERT INTO sync_logs (product_id, platform, action, status, details)
      VALUES (${product_id}, ${platform}, 'PUBLISH', 'success', ${`Published listing ${externalId} at $${listed_price}`});
    `;

    res.json(listing);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. POST /api/sales — Record a sale & auto-delist when stock hits 0
app.post('/api/sales', async (req, res) => {
  const { product_id, platform, quantity_sold = 1, sale_price } = req.body;
  try {
    // Atomic transaction: deduct stock and log the sale together
    const [updatedProduct] = await sql.transaction([
      sql`
        UPDATE products
        SET quantity = GREATEST(0, quantity - ${quantity_sold}), updated_at = NOW()
        WHERE id = ${product_id}
        RETURNING *;
      `,
      sql`
        INSERT INTO sales (product_id, platform, quantity_sold, sale_price)
        VALUES (${product_id}, ${platform}, ${quantity_sold}, ${sale_price});
      `
    ]);

    const product = updatedProduct[0];
    if (!product) return res.status(404).json({ error: 'Product not found' });

    // If out of stock, end eBay/Whatnot listings and flag Mercari for manual delist
    if (product.quantity === 0) {
      await sql`
        UPDATE marketplace_listings
        SET status = CASE 
          WHEN platform = 'mercari' THEN 'delist_needed'
          ELSE 'ended'
        END,
        last_synced_at = NOW()
        WHERE product_id = ${product_id} AND status = 'active';
      `;

      await sql`
        INSERT INTO sync_logs (product_id, platform, action, status, details)
        VALUES (${product_id}, 'all', 'AUTO_DELIST', 'success', 'Stock hit 0. Ended eBay/Whatnot and flagged Mercari for delisting.');
      `;
    }

    res.json({ product, auto_delisted: product.quantity === 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. GET /api/logs — Fetch recent sync events for the Sync Log drawer
app.get('/api/logs', async (req, res) => {
  try {
    const logs = await sql`
      SELECT sl.*, p.sku, p.title
      FROM sync_logs sl
      LEFT JOIN products p ON sl.product_id = p.id
      ORDER BY sl.created_at DESC
      LIMIT 50;
    `;
    res.json(logs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6b. POST /api/sync/inventory — Set a product's quantity by SKU and log a
// sync event for each marketplace listing it has. Adapted from the Gemini
// sync snippet the user supplied 2026-12-20, fitted to the real schema
// (products + marketplace_listings + sync_logs). Note: no live eBay/Mercari
// API is connected yet, so this records the sync intent in sync_logs and
// stamps last_synced_at; it does not push quantities to the marketplaces.
app.post('/api/sync/inventory', async (req, res) => {
  const { sku, quantity, source = 'manual' } = req.body || {};
  if (!sku || typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 0) {
    return res.status(400).json({ error: 'A valid SKU and non-negative whole-number quantity are required.' });
  }
  try {
    const [item] = await sql`
      UPDATE products
      SET quantity = ${quantity}, updated_at = NOW()
      WHERE sku = ${sku}
      RETURNING id, sku, title, quantity;
    `;
    if (!item) return res.status(404).json({ error: `Item with SKU "${sku}" not found.` });

    const listings = await sql`
      SELECT platform, external_listing_id FROM marketplace_listings WHERE product_id = ${item.id};
    `;
    const results = [];
    for (const listing of listings) {
      await sql`
        UPDATE marketplace_listings SET last_synced_at = NOW(), updated_at = NOW()
        WHERE product_id = ${item.id} AND platform = ${listing.platform};
      `;
      await sql`
        INSERT INTO sync_logs (product_id, platform, action, status, details)
        VALUES (${item.id}, ${listing.platform}, 'SYNC_QUANTITY', 'recorded',
                ${`Quantity set to ${quantity} via ${source}; marketplace push not connected yet`});
      `;
      results.push({ platform: listing.platform, listingId: listing.external_listing_id, syncedQuantity: quantity, status: 'recorded' });
    }
    if (listings.length === 0) {
      await sql`
        INSERT INTO sync_logs (product_id, platform, action, status, details)
        VALUES (${item.id}, NULL, 'SYNC_QUANTITY', 'recorded',
                ${`Quantity set to ${quantity} via ${source}; no marketplace listings`});
      `;
    }
    res.json({ message: 'Inventory updated and sync recorded.', item, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6c. GET /api/sync/status/:sku — Current quantity, listings, last sync event
app.get('/api/sync/status/:sku', async (req, res) => {
  const { sku } = req.params;
  try {
    const [item] = await sql`
      SELECT id, sku, title, quantity, updated_at FROM products WHERE sku = ${sku};
    `;
    if (!item) return res.status(404).json({ error: `Item with SKU "${sku}" not found.` });
    const listings = await sql`
      SELECT platform, external_listing_id, status, last_synced_at
      FROM marketplace_listings WHERE product_id = ${item.id};
    `;
    const [lastSync] = await sql`
      SELECT platform, action, status, details, created_at FROM sync_logs
      WHERE product_id = ${item.id} ORDER BY created_at DESC LIMIT 1;
    `;
    res.json({ item, listings, lastSync: lastSync || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. POST /api/analyze-photo — AI vision: identify a photographed item and
// suggest title, category, description and list price for Quick Add.
// Provider: Gemini first (GEMINI_API_KEY, model GEMINI_MODEL or
// 'gemini-3.5-flash'), with OpenAI (OPENAI_API_KEY, gpt-4o-mini) as a
// fallback. The photo itself is NOT stored in the database — only the
// auto-filled fields the user saves via POST /api/inventory.
async function analyzeWithGemini(image, mime, base64) {
  const apiKey = process.env.GEMINI_API_KEY;
  // Default verified live with this key: gemini-flash-latest hung, and
  // gemini-2.5-flash / gemini-3.8-flash timed out or 404'd for new users.
  // gemini-3.5-flash answered in ~3s. Override with GEMINI_MODEL if needed.
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  let upstream;
  try {
    upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: 'You identify products for resale inventory, often fishing tackle. Reply with JSON only, no other text.' }] },
          contents: [{ parts: [
            { text: 'Identify this product from the photo. Return JSON with: "title" (a clear resale listing title, including brand/model if visible), "category" (e.g. "Fishing Lures", "Fishing Reels", "Tackle Boxes"), "description" (2-3 sentence listing description for a buyer), "suggested_list_price" (a realistic USD resale price as a number, or null if you cannot judge it). If you cannot identify it, set title to "Unknown item" and describe what you can see.' },
            { inlineData: { mimeType: mime, data: base64 } },
          ] }],
          // 2048, not 500: Gemini 3.5 spends output tokens on internal
          // thinking first, and 500 cut the answer off mid-title
          // (finishReason MAX_TOKENS, only ~20 answer tokens produced).
          generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 2048, temperature: 0.2 },
        }),
      },
    );
  } finally { clearTimeout(timeout); }
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    throw new Error(`Gemini returned ${upstream.status}. ${detail.slice(0, 200)}`);
  }
  const payload = await upstream.json();
  const text = payload.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '{}';
  return JSON.parse(text.replace(/```json|```/g, '').trim());
}

async function analyzeWithOpenAI(image) {
  const apiKey = process.env.OPENAI_API_KEY;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  let upstream;
  try {
    upstream = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        max_tokens: 500,
        messages: [
          { role: 'system', content: 'You identify products for resale inventory, often fishing tackle. Reply with JSON only, no other text.' },
          { role: 'user', content: [
            { type: 'text', text: 'Identify this product from the photo. Return JSON with: "title" (a clear resale listing title, including brand/model if visible), "category" (e.g. "Fishing Lures", "Fishing Reels", "Tackle Boxes"), "description" (2-3 sentence listing description for a buyer), "suggested_list_price" (a realistic USD resale price as a number, or null if you cannot judge it). If you cannot identify it, set title to "Unknown item" and describe what you can see.' },
            { type: 'image_url', image_url: { url: image } },
          ] },
        ],
      }),
    });
  } finally { clearTimeout(timeout); }
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    throw new Error(`OpenAI returned ${upstream.status}. ${detail.slice(0, 200)}`);
  }
  const payload = await upstream.json();
  return JSON.parse((payload.choices?.[0]?.message?.content || '{}').replace(/```json|```/g, '').trim());
}

app.post('/api/analyze-photo', async (req, res) => {
  try {
    const { image } = req.body || {};
    if (!image || typeof image !== 'string' || !image.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Send a photo as an image data URL (data:image/jpeg;base64,...).' });
    }
    const mime = image.slice(5, image.indexOf(';'));
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
      return res.status(400).json({ error: `Unsupported image type ${mime}. Use a JPEG, PNG, or WebP photo.` });
    }
    const base64 = image.slice(image.indexOf(',') + 1);
    const approxBytes = Math.floor(base64.length * 3 / 4);
    if (approxBytes > 8 * 1024 * 1024) {
      return res.status(413).json({ error: 'Photo is over 8 MB — take a smaller one.' });
    }
    const hasGemini = Boolean(process.env.GEMINI_API_KEY);
    const hasOpenAI = Boolean(process.env.OPENAI_API_KEY);
    if (!hasGemini && !hasOpenAI) {
      return res.status(501).json({
        code: 'AI_NOT_CONFIGURED',
        error: 'AI vision is not configured yet. Add GEMINI_API_KEY to .env.local (get one at Google AI Studio), restart the app, and try again. You can still add the item manually in the meantime.',
      });
    }
    let parsed;
    try {
      parsed = hasGemini
        ? await analyzeWithGemini(image, mime, base64)
        : await analyzeWithOpenAI(image);
    } catch (err) {
      return res.status(502).json({ error: `AI vision failed: ${err.message}. Check the API key and try again, or fill the fields manually.` });
    }
    res.json({
      title: typeof parsed.title === 'string' ? parsed.title : 'Unknown item',
      category: typeof parsed.category === 'string' ? parsed.category : '',
      description: typeof parsed.description === 'string' ? parsed.description : '',
      suggested_list_price: (() => {
        const v = parsed.suggested_list_price;
        if (typeof v === 'number') return v;
        if (typeof v === 'string') {
          const n = Number(v.replace(/[^0-9.]/g, ''));
          return Number.isFinite(n) && n > 0 ? n : null;
        }
        return null;
      })(),
      provider: hasGemini ? 'gemini' : 'openai',
    });
  } catch (err) {
    res.status(502).json({ error: `AI vision failed: ${err.message}. Try again or fill the fields manually.` });
  }
});

// 8. POST /api/lookup-barcode — Look up a scanned UPC/EAN in free product
// databases so Quick Add can auto-fill title/category/description; the
// user only adds price and quantity. Sources, in order: UPCitemdb (trial
// endpoint, no key), Open Food Facts, Open Products Facts. Returns
// { found: false } when no database knows the code.
async function fetchJson(url, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'OmniStock/1.0 (personal inventory app)' },
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/lookup-barcode', async (req, res) => {
  const code = String(req.body?.code || '').replace(/[^0-9]/g, '');
  if (code.length < 8 || code.length > 14) {
    return res.status(400).json({ error: 'Send a barcode of 8–14 digits.' });
  }

  // UPCitemdb trial endpoint: broad retail coverage, no key required.
  const upc = await fetchJson(`https://api.upcitemdb.com/prod/trial/lookup?upc=${code}`);
  const item = upc?.items?.[0];
  if (item?.title) {
    const description = [item.description, item.brand ? `Brand: ${item.brand}` : '']
      .filter(Boolean).join('\n');
    return res.json({
      found: true, source: 'upcitemdb',
      title: item.title, brand: item.brand || '',
      category: item.category || '', description,
    });
  }

  // Open Food Facts / Open Products Facts: free, keyless, community data.
  for (const host of ['world.openfoodfacts.org', 'world.openproductsfacts.org']) {
    const data = await fetchJson(`https://${host}/api/v2/product/${code}.json`);
    const p = data?.product;
    const title = p?.product_name || p?.generic_name;
    if (data?.status === 1 && title) {
      const brand = (p.brands || '').split(',')[0].trim();
      const category = (p.categories || '').split(',').pop()?.trim() || '';
      const description = [p.generic_name, brand ? `Brand: ${brand}` : '']
        .filter(Boolean).join('\n');
      return res.json({
        found: true, source: host,
        title: brand && !title.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${title}` : title,
        brand, category, description,
      });
    }
  }

  res.json({ found: false, code });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`OmniStock API running on http://localhost:${PORT}`));
