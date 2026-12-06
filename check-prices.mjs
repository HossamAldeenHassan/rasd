// فحص أسعار من تسعيرة (ts3era.com) — من غير أي مكتبات خارجية
import { readFile, writeFile } from 'node:fs/promises';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

async function fetchOnce(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, 'accept-language': 'ar,en;q=0.8' },
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.text();
  return { status: res.status, body };
}

function extractOffers(html) {
  const blocks = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const b of blocks) {
    let data;
    try { data = JSON.parse(b[1].trim()); } catch { continue; }
    const items = Array.isArray(data) ? data : (data['@graph'] || [data]);
    for (const item of items) {
      if (!item || item['@type'] !== 'Product') continue;
      const agg = item.offers;
      if (!agg) continue;
      const list = Array.isArray(agg.offers) ? agg.offers : (agg.offers ? [agg.offers] : []);
      const offers = list.map((o) => ({
        store: o.seller?.name || '',
        price: o.price != null ? Number(o.price) : null,
        currency: o.priceCurrency || 'EGP',
        in_stock: !/OutOfStock/i.test(String(o.availability || '')),
        url: o.url || '',
      })).filter((o) => o.price != null && o.store);
      if (!offers.length) continue;
      offers.sort((a, b) => a.price - b.price);
      return { title: (item.name || '').trim(), offers };
    }
  }
  return null;
}

async function checkProduct(p) {
  const base = { id: p.id, name: p.name || '', url: p.url, checked_at: new Date().toISOString() };
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { status, body } = await fetchOnce(p.url);
      if (status !== 200) { last = { ...base, status: 'http-' + status, title: '', offers: [], cheapest: null }; }
      else {
        const parsed = extractOffers(body);
        if (!parsed) last = { ...base, status: 'no-price', title: '', offers: [], cheapest: null };
        else return { ...base, status: 'ok', title: parsed.title, offers: parsed.offers, cheapest: parsed.offers[0] };
      }
    } catch (e) {
      last = { ...base, status: 'error', note: String(e.message || e).slice(0, 120), title: '', offers: [], cheapest: null };
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
  }
  return last;
}

const products = JSON.parse(await readFile(new URL('./products.json', import.meta.url), 'utf8'));
const list = Array.isArray(products) ? products : products.products || [];
const results = [];
for (const p of list) {
  const r = await checkProduct(p);
  console.log(`${r.id}: ${r.status}${r.cheapest ? ' | ' + r.cheapest.store + ' ' + r.cheapest.price : ''}`);
  results.push(r);
}

await writeFile(new URL('./prices.json', import.meta.url), JSON.stringify({
  updated_at: new Date().toISOString(),
  source: 'ts3era.com',
  note: 'السعر الأرخص لكل منتج مع أسعار كل متجر. لو status مش ok يبقى القراءة فشلت.',
  products: results,
}, null, 2) + '\n', 'utf8');

// تاريخ: نضيف سطر بس لو السعر الأرخص اتغير عن آخر قراءة لنفس المنتج
let history = [];
try { history = JSON.parse(await readFile(new URL('./history.json', import.meta.url), 'utf8')); } catch { history = []; }
if (!Array.isArray(history)) history = [];
let added = 0;
for (const r of results) {
  if (r.status !== 'ok') continue;
  const prev = [...history].reverse().find((h) => h.id === r.id);
  if (prev && prev.cheapest_price === r.cheapest.price) continue;
  history.push({
    date: r.checked_at.slice(0, 10),
    ts: r.checked_at,
    id: r.id,
    name: r.name,
    cheapest_store: r.cheapest.store,
    cheapest_price: r.cheapest.price,
    currency: r.cheapest.currency,
    offers: r.offers.map((o) => `${o.store}:${o.price}`).join('|'),
  });
  added++;
}
await writeFile(new URL('./history.json', import.meta.url), JSON.stringify(history, null, 2) + '\n', 'utf8');
console.log('history entries added:', added);
