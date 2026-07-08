// src/sockets/live.js — WebSocket layer for live auction rooms
//
// Protocol (JSON messages):
//   client → server: { type:'join', showId }            join a room
//                     { type:'bid',  itemId, amount }    place a bid (auth required)
//                     { type:'chat', showId, text }      chat message
//                     { type:'leave', showId }
//   server → client: { type:'bid',  item, bid, leader }  broadcast on new bid
//                     { type:'chat', user, text, color }
//                     { type:'viewers', showId, count }
//                     { type:'sold', itemId, winnerId, amount }
//                     { type:'error', code }
//
import { WebSocketServer } from 'ws';
import { verifyAccessToken } from '../services/tokens.js';
import { placeBid, BidError } from '../services/bids.js';
import { query } from '../db/pool.js';
import { logger } from '../utils/logger.js';

const rooms = new Map();   // showId -> Set<ws>

function roomFor(showId) {
  if (!rooms.has(showId)) rooms.set(showId, new Set());
  return rooms.get(showId);
}
function broadcast(showId, payload) {
  const msg = JSON.stringify(payload);
  for (const ws of roomFor(showId)) {
    if (ws.readyState === ws.OPEN) ws.send(msg);
  }
}
function viewerCount(showId) { return roomFor(showId).size; }

export function attachLiveSocket(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/live' });

  wss.on('connection', (ws, req) => {
    ws.user = null;
    ws.showId = null;

    // Optional auth: ?token=ACCESS_JWT  (needed only to bid/chat as yourself)
    try {
      const url = new URL(req.url, 'http://localhost');
      const token = url.searchParams.get('token');
      if (token) ws.user = verifyAccessToken(token);
    } catch { ws.user = null; }

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      switch (msg.type) {
        case 'join': {
          ws.showId = msg.showId;
          roomFor(msg.showId).add(ws);
          await query('UPDATE live_shows SET viewer_count=$2 WHERE id=$1',
            [msg.showId, viewerCount(msg.showId)]).catch(() => {});
          broadcast(msg.showId, { type: 'viewers', showId: msg.showId, count: viewerCount(msg.showId) });
          break;
        }

        case 'bid': {
          // GATE: must be a verified Full Bidder.
          if (!ws.user) return ws.send(JSON.stringify({ type: 'error', code: 'auth_required' }));
          const { rows } = await query('SELECT auth_status, payment_verified FROM users WHERE id=$1', [ws.user.sub]);
          const u = rows[0];
          if (!u || u.auth_status !== 'full' || !u.payment_verified) {
            return ws.send(JSON.stringify({ type: 'error', code: 'payment_verification_required' }));
          }
          try {
            const { item, bid } = await placeBid({ itemId: msg.itemId, userId: ws.user.sub, amount: msg.amount });
            const showId = item.show_id || ws.showId;
            broadcast(showId, {
              type: 'bid',
              item: { id: item.id, currentBid: Number(item.current_bid), bidCount: item.bid_count, endsAt: item.ends_at },
              bid:  { userId: bid.user_id, amount: Number(bid.amount) },
              leader: bid.user_id,
            });
          } catch (e) {
            const code = e instanceof BidError ? e.code : 'bid_failed';
            ws.send(JSON.stringify({ type: 'error', code }));
          }
          break;
        }

        case 'chat': {
          if (!ws.user) return; // anonymous chat disabled
          const text = String(msg.text || '').slice(0, 240);
          if (!text.trim()) return;
          broadcast(msg.showId, { type: 'chat', userId: ws.user.sub, text });
          break;
        }

        case 'leave': {
          if (ws.showId) {
            roomFor(ws.showId).delete(ws);
            broadcast(ws.showId, { type: 'viewers', showId: ws.showId, count: viewerCount(ws.showId) });
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      if (ws.showId) {
        roomFor(ws.showId).delete(ws);
        broadcast(ws.showId, { type: 'viewers', showId: ws.showId, count: viewerCount(ws.showId) });
      }
    });
  });

  logger.info('Live WebSocket server attached at /ws/live');
  return wss;
}

// Allow other modules (e.g. auction settlement worker) to push SOLD events.
export function broadcastSold(showId, itemId, winnerId, amount) {
  broadcast(showId, { type: 'sold', itemId, winnerId, amount });
}
