// src/routes/items.js — browse, item detail, place bid (REST fallback for WS)
import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requireBidder, requireActiveAccess } from '../middleware/auth.js';
import { placeBid, BidError } from '../services/bids.js';

export const itemsRouter = Router();

// Browse with filters: ?category=&sub=&sort=&freeShip=&liveOnly=
itemsRouter.get('/', async (req, res) => {
  const { category, sub, sort = 'ending', freeShip, liveOnly } = req.query;
  const where = [`i.status IN ('active','live','scheduled')`];
  const params = [];
  if (category) { params.push(category); where.push(`c.name = $${params.length}`); }
  if (sub)      { params.push(sub);      where.push(`sc.name = $${params.length}`); }
  if (freeShip === 'true') where.push('i.free_shipping = TRUE');
  if (liveOnly === 'true') where.push(`i.status = 'live'`);

  const order = {
    'ending':   'i.ends_at ASC NULLS LAST',
    'price-lo': 'i.current_bid ASC',
    'price-hi': 'i.current_bid DESC',
    'bids':     'i.bid_count DESC',
    'rarity':   'i.rarity_score DESC NULLS LAST',
  }[sort] || 'i.ends_at ASC NULLS LAST';

  const { rows } = await query(
    `SELECT i.*, c.name AS category, sc.name AS subcategory
       FROM items i
       LEFT JOIN categories c   ON c.id = i.category_id
       LEFT JOIN subcategories sc ON sc.id = i.subcategory_id
      WHERE ${where.join(' AND ')}
      ORDER BY ${order}
      LIMIT 100`,
    params,
  );
  res.json({ items: rows });
});

itemsRouter.get('/:id', async (req, res) => {
  const { rows } = await query('SELECT * FROM items WHERE id=$1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'not_found' });
  res.json({ item: rows[0] });
});

// REST bid endpoint (mirror of the WS path) — gated to Full Bidders.
const bidSchema = z.object({ amount: z.number().positive() });
itemsRouter.post('/:id/bid', requireBidder, async (req, res) => {
  const parsed = bidSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid_input' });
  try {
    const out = await placeBid({ itemId: req.params.id, userId: req.user.id, amount: parsed.data.amount });
    res.json({ item: out.item, bid: out.bid });
  } catch (e) {
    if (e instanceof BidError) return res.status(409).json({ error: e.code, message: e.message });
    throw e;
  }
});

// Watchlist (requires active, non-expired access)
itemsRouter.post('/:id/watch', requireActiveAccess, async (req, res) => {
  await query(
    `INSERT INTO watchlist(user_id, item_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    [req.user.id, req.params.id]);
  res.json({ ok: true });
});
