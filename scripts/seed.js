// scripts/seed.js — seed categories/subcategories (+ optional demo data)
import { pool, query } from '../src/db/pool.js';
import { logger } from '../src/utils/logger.js';

const CATEGORIES = [
  { name: 'Vintage Womenswear', icon: 'dress',   subs: ['Dresses & Gowns','Outerwear','Knitwear','Skirts','Blouses'] },
  { name: 'Vintage Menswear',   icon: 'coat',    subs: ['Suits & Tailoring','Outerwear','Knitwear','Shirts','Trousers'] },
  { name: 'Designer Fashion',   icon: 'dress',   subs: ['Runway','Ready-to-Wear','Couture','Limited Editions','Archive'] },
  { name: 'Luxury Accessories', icon: 'handbag', subs: ['Handbags','Belts','Scarves','Gloves','Hats'] },
  { name: 'Vintage Watches',    icon: 'watch',   subs: ['Dress Watches','Dive Watches','Chronographs','Pocket Watches','Limited Editions'] },
  { name: 'Vintage Footwear',   icon: 'shoe',    subs: ['Heels','Boots','Loafers','Sneakers','Flats'] },
  { name: 'Antique Furniture',  icon: 'chair',   subs: ['Seating','Tables','Cabinets','Desks','Lighting'] },
  { name: 'Decorative Objects', icon: 'lamp',    subs: ['Lamps','Mirrors','Ceramics','Glass','Sculpture'] },
];

async function run() {
  for (const c of CATEGORIES) {
    const { rows } = await query(
      `INSERT INTO categories(name, icon_key) VALUES ($1,$2)
       ON CONFLICT (name) DO UPDATE SET icon_key=$2 RETURNING id`,
      [c.name, c.icon]);
    const catId = rows[0].id;
    for (const s of c.subs) {
      await query(
        `INSERT INTO subcategories(category_id, name) VALUES ($1,$2)
         ON CONFLICT (category_id, name) DO NOTHING`,
        [catId, s]);
    }
  }
  logger.info(`Seeded ${CATEGORIES.length} categories + subcategories`);
  await pool.end();
}

run().catch((err) => { logger.error({ err }, 'seed failed'); process.exit(1); });
