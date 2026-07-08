// src/routes/marketMatch.js — premium Market Match™ (SerpApi Google Lens)
import { Router } from 'express';
import { config } from '../config/env.js';
import { query } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';

export const marketMatchRouter = Router();

// GET /api/market-match/:itemId  — premium-gated comparable search
marketMatchRouter.get('/:itemId', requireAuth, async (req, res) => {
  // Premium gate
  if (!req.user.is_premium) {
    return res.status(402).json({ error: 'premium_required', price: '$24.99/mo' });
  }

  const { rows: itemRows } = await query('SELECT * FROM items WHERE id=$1', [req.params.itemId]);
  const item = itemRows[0];
  if (!item) return res.status(404).json({ error: 'item_not_found' });

  // Serve from cache if fresh.
  const cached = await query(
    'SELECT payload, expires_at FROM market_match_cache WHERE item_id=$1', [item.id]);
  if (cached.rows[0] && new Date(cached.rows[0].expires_at).getTime() > Date.now()) {
    return res.json({ ...cached.rows[0].payload, cached: true });
  }

  // No API key configured → return a clear "not live" response.
  if (!config.marketMatch.apiKey) {
    return res.json({ live: false, reason: 'no_api_key', comps: [] });
  }
  if (!item.image_url) {
    return res.json({ live: false, reason: 'item_has_no_image', comps: [] });
  }

  // Live SerpApi Google Lens request.
  try {
    const url = new URL(config.marketMatch.endpoint || 'https://serpapi.com/search');
    url.searchParams.set('engine', 'google_lens');
    url.searchParams.set('url', item.image_url);
    url.searchParams.set('type', 'products');
    url.searchParams.set('api_key', config.marketMatch.apiKey);
    const r = await fetch(url);
    const json = await r.json();
    const payload = normalizeLens(json, item);

    const ttl = new Date(Date.now() + config.marketMatch.cacheTtlHours * 3600_000);
    await query(
      `INSERT INTO market_match_cache(item_id, payload, expires_at)
       VALUES ($1,$2,$3)
       ON CONFLICT (item_id) DO UPDATE SET payload=$2, fetched_at=now(), expires_at=$3`,
      [item.id, payload, ttl]);

    res.json({ ...payload, cached: false });
  } catch (err) {
    res.status(502).json({ error: 'market_match_upstream_failed' });
  }
});

function parsePrice(v) {
  if (typeof v === 'number') return v;
  if (!v) return 0;
  const n = parseFloat(String(v).replace(/[^0-9.]/g, ''));
  return isNaN(n) ? 0 : n;
}
function normalizeLens(json, item) {
  const raw = (json.products || json.visual_matches || []).slice(0, 4);
  const comps = raw.map((r, i) => ({
    source: r.source || r.seller || 'Web',
    title:  r.title  || item.title,
    sold:   parsePrice(r.price?.extracted_value ?? r.price?.value ?? r.price) || Number(item.current_bid),
    date:   r.date || 'Listed',
    match:  Math.max(78, 97 - i * 4),
    state:  r.in_stock === false ? 'Sold' : 'Active',
    link:   r.link || null,
  })).filter(c => c.sold > 0);
  const prices = comps.map(c => c.sold).sort((a, b) => a - b);
  return {
    live: true,
    lowEst:  prices.length ? Math.round(prices[0] * 0.92 / 50) * 50 : null,
    highEst: prices.length ? Math.round(prices[prices.length - 1] * 1.08 / 50) * 50 : null,
    confidence: comps.length >= 3 ? 'High' : 'Medium',
    comps,
  };
}
