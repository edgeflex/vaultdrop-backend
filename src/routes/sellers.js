// src/routes/sellers.js — Seller Studio API (lease-holders)
import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { requireSeller } from '../middleware/auth.js';

export const sellersRouter = Router();

// Studio dashboard metrics
sellersRouter.get('/studio/dashboard', requireSeller, async (req, res) => {
  const sellerId = req.seller.id;
  const [{ rows: rev }, { rows: inv }, { rows: shows }, { rows: addons }] = await Promise.all([
    query(
      `SELECT COALESCE(SUM(current_bid),0) AS revenue_30d, COUNT(*) AS sales_30d
         FROM items WHERE seller_id=$1 AND status='sold' AND updated_at > now() - interval '30 days'`,
      [sellerId]),
    query(`SELECT COUNT(*) AS active_listings FROM items WHERE seller_id=$1 AND status IN ('active','live','scheduled')`, [sellerId]),
    query(`SELECT COUNT(*) AS live_30d FROM live_shows WHERE seller_id=$1 AND started_at > now() - interval '30 days'`, [sellerId]),
    query(`SELECT addon, active FROM seller_addons WHERE seller_id=$1`, [sellerId]),
  ]);
  res.json({
    shop: { name: req.seller.shop_name, category: req.seller.category, rating: req.seller.rating, followers: req.seller.followers, leasePlan: req.seller.lease_plan },
    metrics: {
      revenue30d: Number(rev[0].revenue_30d),
      sales30d: Number(rev[0].sales_30d),
      activeListings: Number(inv[0].active_listings),
      liveShows30d: Number(shows[0].live_30d),
    },
    addons: Object.fromEntries(addons.map(a => [a.addon, a.active])),
  });
});

// Inventory list
sellersRouter.get('/studio/inventory', requireSeller, async (req, res) => {
  const { rows } = await query(
    `SELECT * FROM items WHERE seller_id=$1 ORDER BY created_at DESC`, [req.seller.id]);
  res.json({ items: rows });
});

// Create / update a listing
const itemSchema = z.object({
  title: z.string().min(2),
  description: z.string().optional(),
  startBid: z.number().positive(),
  reservePrice: z.number().positive().optional(),
  categoryId: z.number().optional(),
  subcategoryId: z.number().optional(),
  imageUrl: z.string().url().optional(),
  freeShipping: z.boolean().optional(),
});
sellersRouter.post('/studio/inventory', requireSeller, async (req, res) => {
  const p = itemSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'invalid_input', details: p.error.flatten() });
  const d = p.data;
  const { rows } = await query(
    `INSERT INTO items(seller_id, title, description, start_bid, reserve_price, category_id, subcategory_id, image_url, free_shipping, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active') RETURNING *`,
    [req.seller.id, d.title, d.description || null, d.startBid, d.reservePrice || null,
     d.categoryId || null, d.subcategoryId || null, d.imageUrl || null, !!d.freeShipping]);
  res.status(201).json({ item: rows[0] });
});

// Shows (scheduler)
sellersRouter.get('/studio/shows', requireSeller, async (req, res) => {
  const { rows } = await query(
    `SELECT * FROM live_shows WHERE seller_id=$1 ORDER BY scheduled_at ASC NULLS LAST`, [req.seller.id]);
  res.json({ shows: rows });
});
sellersRouter.post('/studio/shows', requireSeller, async (req, res) => {
  const { title, scheduledAt } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title_required' });
  const { rows } = await query(
    `INSERT INTO live_shows(seller_id, title, scheduled_at, status)
     VALUES ($1,$2,$3,$4) RETURNING *`,
    [req.seller.id, title, scheduledAt || null, scheduledAt ? 'scheduled' : 'draft']);
  res.status(201).json({ show: rows[0] });
});

// Public shop page
sellersRouter.get('/:slug', async (req, res) => {
  const { rows } = await query('SELECT * FROM seller_profiles WHERE shop_slug=$1', [req.params.slug]);
  if (!rows[0]) return res.status(404).json({ error: 'not_found' });
  const items = await query(`SELECT * FROM items WHERE seller_id=$1 AND status IN ('active','live','scheduled')`, [rows[0].id]);
  res.json({ shop: rows[0], items: items.rows });
});
