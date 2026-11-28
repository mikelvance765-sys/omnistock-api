-- OmniStock schema, inferred from index.js queries.
-- Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  sku TEXT,
  barcode TEXT,
  title TEXT NOT NULL,
  category TEXT,
  condition TEXT DEFAULT 'New',
  cost_basis NUMERIC DEFAULT 0,
  list_price NUMERIC,
  quantity INTEGER DEFAULT 1,
  ai_copy JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketplace_listings (
  id SERIAL PRIMARY KEY,
  product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  external_listing_id TEXT,
  status TEXT,
  listed_price NUMERIC,
  whatnot_show_queue BOOLEAN DEFAULT FALSE,
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (product_id, platform)
);

CREATE TABLE IF NOT EXISTS sales (
  id SERIAL PRIMARY KEY,
  product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
  platform TEXT,
  quantity_sold INTEGER DEFAULT 1,
  sale_price NUMERIC,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sync_logs (
  id SERIAL PRIMARY KEY,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  platform TEXT,
  action TEXT,
  status TEXT,
  details TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
