// src/services/bids.js — atomic bid placement
import { withTx } from '../db/pool.js';

export class BidError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

// Place a bid atomically. Locks the item row to prevent races where two
// bidders read the same current_bid. Returns { item, bid }.
export async function placeBid({ itemId, userId, amount }) {
  return withTx(async (c) => {
    // Lock the item row.
    const itemRes = await c.query('SELECT * FROM items WHERE id=$1 FOR UPDATE', [itemId]);
    const item = itemRes.rows[0];
    if (!item) throw new BidError('item_not_found');
    if (!['live', 'active'].includes(item.status)) throw new BidError('item_not_biddable');
    if (item.ends_at && new Date(item.ends_at).getTime() <= Date.now()) {
      throw new BidError('auction_ended');
    }

    const floor = Number(item.current_bid) || Number(item.start_bid);
    if (Number(amount) <= floor) {
      throw new BidError('bid_too_low', `Bid must exceed ${floor}`);
    }

    // Mark prior winning bid as outbid.
    await c.query(
      `UPDATE bids SET status='outbid' WHERE item_id=$1 AND status='winning'`, [itemId]);

    // Insert the new winning bid.
    const bidRes = await c.query(
      `INSERT INTO bids(item_id, user_id, amount, status) VALUES ($1,$2,$3,'winning') RETURNING *`,
      [itemId, userId, amount]);

    // Update item aggregates. Soft-close extension: if <15s remain, push to 15s.
    const extendSql = item.ends_at
      ? `, ends_at = GREATEST(ends_at, now() + interval '15 seconds')`
      : '';
    const updated = await c.query(
      `UPDATE items
          SET current_bid = $2,
              bid_count   = bid_count + 1,
              winner_id   = $3
              ${extendSql}
        WHERE id = $1
      RETURNING *`,
      [itemId, amount, userId]);

    return { item: updated.rows[0], bid: bidRes.rows[0] };
  });
}

// Settle an auction when it ends: mark winner, flip item to 'sold'.
export async function settleAuction(itemId) {
  return withTx(async (c) => {
    const itemRes = await c.query('SELECT * FROM items WHERE id=$1 FOR UPDATE', [itemId]);
    const item = itemRes.rows[0];
    if (!item || item.status === 'sold' || item.status === 'ended') return item;
    const winning = await c.query(
      `SELECT * FROM bids WHERE item_id=$1 AND status='winning' ORDER BY amount DESC LIMIT 1`, [itemId]);
    const hasWinner = winning.rowCount > 0 &&
      (!item.reserve_price || Number(item.current_bid) >= Number(item.reserve_price));
    await c.query(
      `UPDATE items SET status=$2, winner_id=$3 WHERE id=$1`,
      [itemId, hasWinner ? 'sold' : 'ended', hasWinner ? winning.rows[0].user_id : null]);
    if (hasWinner) {
      await c.query(`UPDATE bids SET status='won' WHERE id=$1`, [winning.rows[0].id]);
    }
    return { ...item, status: hasWinner ? 'sold' : 'ended' };
  });
}
