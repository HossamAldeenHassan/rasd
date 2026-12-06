// فحص أسعار من أكتر من متجر مصري — من غير أي مكتبات خارجية
//
// الفكرة: كل منتج في products.json ممكن يكون له أكتر من رابط (رابط لكل متجر أو مصدر).
// السكريبت بيجيب كل رابط، بيطلّع منه العروض (متجر + سعر)، بيجمعهم كلهم في قائمة واحدة،
// بيرتبهم من الأرخص للأغلى، وبيعمل cheapest = أول واحد.
//
// مفيش أي رقم بيتخترع: لو مصدر فشل أو مفيش سعر في الصفحة، بيتسجّل فشل ومش بيتحط عرض وهمي.
import { readFile, writeFile } from 'node:fs/promises';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 30000;
const RETRIES = 2;
const CONCURRENCY = 3;

// تعريف المصادر: الاسم اللي بيظهر للمستخدم + شكل استخراج السعر.
// store: اسم المتجر اللي بيتكتب لو الصفحة نفسها مش بتقول اسم البائع.
// offers_are_pages: لو المصدر مقارنة أسعار (مش متجر)، العروض بتيجي بأسماء متاجر تانية.
const SOURCES = {
  'ts3era.com': { store: 'تسعيرة', kind: 'aggregator' },
  'sa3arly.com': { store: 'سعرلي', kind: 'aggregator' },
  'rayashop.com': { store: 'راية شوب', kind: 'store' },
  'elbadrgroupeg.store': { store: 'البدر جروب', kind: 'store' },
  'dream2000.com': { store: 'دريم 2000', kind: 'store' },
  'compume.com.eg': { store: 'كومبيومي', kind: 'store' },
  'btech.com': { store: 'B.TECH', kind: 'store' },
  '2b.com.eg': { store: '2B', kind: 'store' },
  'jumia.com.eg': { store: 'جوميا', kind: 'store' },
  'noon.com': { store: 'نون', kind: 'store' },
  'amazon.eg': { store: 'أمازون', kind: 'store' },
  'elarabygroup.com': { store: 'العربي جروب', kind: 'store' },
  'asarak.com': { store: 'أسعارك', kind: 'aggregator' },
};

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function sourceInfo(url) {
  const host = hostOf(url);
  const key = Object.keys(SOURCES).find((k) => host === k || host.endsWith('.' + k));
  return key ? { key, ...SOURCES[key] } : { key: host, store: host, kind: 'store' };
}

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'ar,en;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = await res.text();
  return { status: res.status, body };
}

// استخراج كل بلوكات JSON-LD من الصفحة
function jsonLdBlocks(html) {
  const out = [];
  const re = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].trim().replace(/^<!--/, '').replace(/-->$/, '');
    try { out.push(JSON.parse(raw)); } catch { /* بلوك مش JSON صالح — بنتخطاه */ }
  }
  return out;
}

function flatten(node, acc = []) {
  if (!node) return acc;
  if (Array.isArray(node)) { for (const n of node) flatten(n, acc); return acc; }
  if (typeof node !== 'object') return acc;
  acc.push(node);
  if (node['@graph']) flatten(node['@graph'], acc);
  return acc;
}

function isProduct(node) {
  const t = node['@type'];
  return t === 'Product' || (Array.isArray(t) && t.includes('Product'));
}

// أسماء المتاجر بتختلف بين المصادر (Raya Shop / راية شوب / rayashop).
// بنوحّدها عشان المتجر الواحد ميتكررش مرتين في نفس المنتج.
const STORE_ALIASES = {
  'raya shop': 'راية شوب', 'rayashop': 'راية شوب', 'raya': 'راية شوب', 'راية شوب': 'راية شوب',
  'b.tech': 'B.TECH', 'btech': 'B.TECH', 'بي تك': 'B.TECH', 'بي.تك': 'B.TECH',
  'noon': 'نون', 'نون': 'نون', 'noon.com': 'نون',
  'amazon': 'أمازون', 'amazon.eg': 'أمازون', 'أمازون': 'أمازون',
  'jumia': 'جوميا', 'jumia.com.eg': 'جوميا', 'جوميا': 'جوميا',
  '2b': '2B', '2b.com.eg': '2B', 'توبي': '2B',
  'dream 2000': 'دريم 2000', 'dream2000': 'دريم 2000', 'دريم 2000': 'دريم 2000',
  'compume': 'كومبيومي', 'كومبيومي': 'كومبيومي',
  'elbadr group': 'البدر جروب', 'elbadr': 'البدر جروب', 'البدر جروب': 'البدر جروب',
  'البدر جروب - elbadr group stores': 'البدر جروب',
  'elaraby group': 'العربي جروب', 'العربي جروب': 'العربي جروب',
  'ts3era': 'تسعيرة', 'sa3arly': 'سعرلي',
};

function normalizeStore(name) {
  const raw = String(name || '').trim();
  const key = raw.toLowerCase().replace(/\s+/g, ' ');
  if (STORE_ALIASES[key]) return STORE_ALIASES[key];
  const partial = Object.keys(STORE_ALIASES).find((k) => k.length > 3 && (key.includes(k) || k.includes(key)));
  return partial ? STORE_ALIASES[partial] : raw;
}

function num(v) {
  if (v === null || v === undefined) return null;
  const n = Number(String(v).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function offersFromProduct(product, fallbackStore, pageUrl) {
  const raw = product.offers;
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.offers)) list = raw.offers;
    else if (raw.offers && typeof raw.offers === 'object') list = [raw.offers];
    else if (raw.price !== undefined) list = [raw];
  }
  const offers = [];
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const price = num(o.price) ?? num(o.lowPrice);
    if (price === null) continue;
    const seller = (o.seller && typeof o.seller === 'object') ? o.seller.name : o.seller;
    const availability = String(o.availability || '');
    offers.push({
      store: normalizeStore(seller || fallbackStore),
      price,
      currency: String(o.priceCurrency || 'EGP').toUpperCase(),
      in_stock: availability ? !/OutOfStock|SoldOut|Discontinued/i.test(availability) : true,
      url: typeof o.url === 'string' && o.url.startsWith('http') ? o.url : pageUrl,
    });
  }
  return offers;
}

function imageFromProduct(product) {
  const img = product.image;
  if (typeof img === 'string') return img;
  if (Array.isArray(img) && typeof img[0] === 'string') return img[0];
  if (img && typeof img === 'object' && typeof img.url === 'string') return img.url;
  return null;
}

function ogImage(html) {
  const m = html.match(/<meta[^>]+property\s*=\s*["']og:image["'][^>]+content\s*=\s*["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content\s*=\s*["']([^"']+)["'][^>]+property\s*=\s*["']og:image["']/i);
  return m ? m[1] : null;
}

// استخراج العروض من صفحة واحدة
function extractFromPage(html, source, pageUrl) {
  const products = [];
  for (const block of jsonLdBlocks(html)) {
    for (const node of flatten(block)) {
      if (isProduct(node)) products.push(node);
    }
  }
  const offers = [];
  let title = '';
  let image = null;
  for (const p of products) {
    if (!title && typeof p.name === 'string') title = p.name.trim();
    if (!image) image = imageFromProduct(p);
    offers.push(...offersFromProduct(p, source.store, pageUrl));
  }
  if (!image) image = ogImage(html);
  return { title, image, offers };
}

async function checkSource(url) {
  const source = sourceInfo(url);
  let lastError = null;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const { status, body } = await fetchPage(url);
      if (status !== 200) {
        // 403/429/503 معناها إن الصفحة اتمنعت — مفيش سعر، ومفيش تخمين
        const terminal = status === 403 || status === 429 || status === 404 || status === 410;
        // الحالات المسموح بها في الملف: ok / no-price / http-403 / error
        // أي كود تاني (429 حظر مؤقت، 404، 503) بيتسجّل error والسبب بيتكتب في note
        const result = {
          source: source.key, store: source.store, url,
          status: status === 403 ? 'http-403' : 'error',
          note: 'HTTP ' + status, offers: [], title: '', image: null,
        };
        if (terminal || attempt === RETRIES) return result;
        lastError = result;
        await new Promise((r) => setTimeout(r, attempt * 2500));
        continue;
      }
      const parsed = extractFromPage(body, source, url);
      if (!parsed.offers.length) {
        return { source: source.key, store: source.store, url, status: 'no-price', offers: [], title: parsed.title, image: parsed.image };
      }
      return { source: source.key, store: source.store, url, status: 'ok', offers: parsed.offers, title: parsed.title, image: parsed.image };
    } catch (e) {
      lastError = {
        source: source.key, store: source.store, url,
        status: 'error', offers: [], title: '', image: null,
        note: String(e && e.message ? e.message : e).slice(0, 140),
      };
      if (attempt < RETRIES) await new Promise((r) => setTimeout(r, attempt * 2500));
    }
  }
  return lastError || { source: source.key, store: source.store, url, status: 'error', offers: [], title: '', image: null };
}

function sourceUrls(product) {
  // الشكل الجديد: sources: [{ source?, url }] أو offers: [...] — والشكل القديم: url واحد
  const list = [];
  const push = (u, src) => {
    if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) return;
    if (list.some((x) => x.url === u)) return;
    list.push({ url: u, source: src });
  };
  if (Array.isArray(product.sources)) for (const s of product.sources) push(s && s.url, s && s.source);
  if (Array.isArray(product.offers)) for (const s of product.offers) push(s && s.url, s && s.source);
  push(product.url, product.source);
  return list;
}

async function checkProduct(p) {
  const urls = sourceUrls(p);
  const base = {
    id: String(p.id),
    name: String(p.name || ''),
    url: String(p.url || (urls[0] && urls[0].url) || ''),
    image: p.image || null,
  };

  if (!urls.length) {
    return { ...base, status: 'error', title: '', offers: [], cheapest: null };
  }

  // بنجيب المصادر بالتوازي بمحدودية عشان منضربش المتاجر بطلبات كتير
  const results = [];
  for (let i = 0; i < urls.length; i += CONCURRENCY) {
    const chunk = urls.slice(i, i + CONCURRENCY);
    const done = await Promise.all(chunk.map((u) => checkSource(u.url)));
    results.push(...done);
  }

  const offers = [];
  let title = '';
  let image = null;
  for (const r of results) {
    if (!title && r.title) title = r.title;
    if (!image && r.image) image = r.image;
    for (const o of r.offers) {
      const offer = { ...o, source: r.source };
      const same = offers.findIndex((x) => x.store === offer.store);
      if (same === -1) { offers.push(offer); continue; }
      const cur = offers[same];
      // نفس المتجر مرتين: بنسيب العرض المتوفر، ولو الاتنين بنفس الحالة الأرخص
      const better = (offer.in_stock && !cur.in_stock) || (offer.in_stock === cur.in_stock && offer.price < cur.price);
      if (better) offers[same] = offer;
    }
  }
  offers.sort((a, b) => a.price - b.price);

  let status = 'ok';
  if (!offers.length) {
    // مفيش سعر من أي مصدر — بنختار أوضح سبب بدل ما نخترع رقم
    const st = results.map((r) => r.status);
    if (st.some((s) => s === 'http-403')) status = 'http-403';
    else if (st.some((s) => s === 'error')) status = 'error';
    else status = 'no-price';
  }

  const note = results.filter((r) => r.note).map((r) => `${r.source}: ${r.note}`).join(' | ');
  return {
    ...base,
    image: base.image || image,
    status,
    ...(note ? { note } : {}),
    title: title || base.name,
    offers,
    cheapest: offers.length ? offers[0] : null,
  };
}

const productsFile = JSON.parse(await readFile(new URL('./products.json', import.meta.url), 'utf8'));
const list = Array.isArray(productsFile) ? productsFile : (productsFile.products || []);
const results = [];

for (const p of list) {
  const r = await checkProduct(p);
  const line = r.cheapest ? `${r.cheapest.store} ${r.cheapest.price} ${r.cheapest.currency}` : '-';
  console.log(`${r.id}: ${r.status} | ${r.offers.length} عرض | الأرخص: ${line}`);
  results.push(r);
}

const now = new Date().toISOString();
await writeFile(new URL('./prices.json', import.meta.url), JSON.stringify({
  updated_at: now,
  source: 'multi',
  note: 'أرخص سعر لكل منتج مع كل العروض اللي اتقرأت. status مش ok معناها القراءة فشلت — مفيش سعر مخترع.',
  products: results,
}, null, 2) + '\n', 'utf8');

// السجل: سطر جديد بس لما السعر الأرخص يتغير لنفس المنتج
let history = [];
try { history = JSON.parse(await readFile(new URL('./history.json', import.meta.url), 'utf8')); } catch { history = []; }
if (!Array.isArray(history)) history = [];
let added = 0;
for (const r of results) {
  if (r.status !== 'ok' || !r.cheapest) continue;
  const prev = [...history].reverse().find((h) => h.id === r.id);
  if (prev && Number(prev.cheapest_price) === Number(r.cheapest.price)) continue;
  history.push({
    date: now.slice(0, 10),
    ts: now,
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
