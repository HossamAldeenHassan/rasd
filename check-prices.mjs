#!/usr/bin/env node
// متتبع أسعار أمازون مصر — من غير أي مكتبات خارجية.
// بيقرا products.json، بيجيب سعر كل منتج من صفحته، وبيحفظ prices.json و history.json.
// قاعدة واحدة ثابتة: لو السعر مش موجود في الصفحة، بنكتب null + سبب. مش بنخترع رقم أبدًا.

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const PRODUCTS_FILE = 'products.json';
const PRICES_FILE = 'prices.json';
const HISTORY_FILE = 'history.json';
const MAX_ATTEMPTS = 4;
const TIMEOUT_MS = 30000;

// الهيدرز دي هي الفرق بين 503 و 200. أمازون بترفض أي طلب شكله سكريبت.
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
  'Upgrade-Insecure-Requests': '1',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- أدوات مساعدة ----------

function normCurrency(raw) {
  const s = String(raw || '').replace(/[\s.]/g, '').toUpperCase();
  if (s.includes('EGP') || s.includes('E£') || s.includes('ج.م') || s.includes('LE')) return 'EGP';
  if (s.includes('SAR') || s.includes('SR')) return 'SAR';
  if (s.includes('AED')) return 'AED';
  if (s.includes('USD') || s.includes('$')) return 'USD';
  if (s.includes('EUR') || s.includes('€')) return 'EUR';
  if (s.includes('GBP') || s.includes('£')) return 'GBP';
  return s || 'EGP';
}

function toNumber(numStr) {
  // 115,800.00 / 1,234.5 / 115800
  const cleaned = String(numStr).replace(/\s/g, '').replace(/,/g, '');
  const n = Number.parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseMoney(text) {
  const t = String(text).replace(/\u00a0/g, ' ').trim();
  if (!t) return null;
  const CUR = '(EGP|SAR|AED|USD|EUR|GBP|E£|US\\$|ج\\.م|€|£|\\$)';
  let m = t.match(new RegExp(CUR + '\\s*([0-9][0-9.,]*)', 'i'));
  let cur, num;
  if (m) {
    cur = m[1];
    num = m[2];
  } else {
    m = t.match(new RegExp('([0-9][0-9.,]*)\\s*' + CUR, 'i'));
    if (!m) return null;
    num = m[1];
    cur = m[2];
  }
  const price = toNumber(num);
  if (!price || price <= 0) return null;
  return { price, currency: normCurrency(cur) };
}

// ---------- استخراج من HTML ----------

function extractTitle(html) {
  const m = html.match(/id="productTitle"[^>]*>([\s\S]*?)<\/span>/);
  if (m) return m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (t) {
    const cleaned = t[1].replace(/\s+/g, ' ').trim();
    const cut = cleaned.split(/\s*[:|]\s*(Amazon|أمازون)/i)[0];
    return cut.slice(0, 300).trim();
  }
  return '';
}

function extractPrice(html) {
  // بنقفل البحث على بلوك السعر الأساسي عشان مناخدش سعر قديم أو سعر منتج تاني في الصفحة.
  const start = html.indexOf('corePrice_feature_div');
  const region = start >= 0 ? html.slice(start, start + 25000) : html;

  // ١) a-offscreen بيبقى فيه السعر كامل مع العملة
  const offscreen = [...region.matchAll(/class="a-offscreen">([^<]*)</g)]
    .map((m) => m[1])
    .filter(Boolean);
  for (const s of offscreen) {
    const p = parseMoney(s);
    if (p) return p;
  }

  // ٢) a-price-whole + a-price-fraction + a-price-symbol
  const whole = region.match(/class="a-price-whole">([^<]*)</);
  if (whole) {
    const w = whole[1].replace(/[^0-9]/g, '');
    const fracM = region.match(/class="a-price-fraction">([^<]*)</);
    const symM = region.match(/class="a-price-symbol">([^<]*)</);
    const frac = fracM ? fracM[1].replace(/[^0-9]/g, '') : '00';
    const n = toNumber(`${w}.${frac || '00'}`);
    if (n && n > 0) {
      return { price: n, currency: normCurrency(symM ? symM[1] : 'EGP') };
    }
  }
  return null;
}

function looksBlocked(html) {
  const probes = [
    'لمتابعة التسوق', // صفحة "انقر لمتابعة التسوق" — حاجز بوت
    'Continue shopping',
    'Enter the characters you see below',
    'Type the characters you see in this image',
    'api-services-support@amazon.com',
    '/errors/validateCaptcha',
  ];
  return probes.some((p) => html.includes(p));
}

// ---------- جلب صفحة واحدة ----------

async function fetchProduct(product) {
  let lastNote = '';

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const startedAt = Date.now();
    let res, html;
    try {
      res = await fetch(product.url, {
        headers: BROWSER_HEADERS,
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      html = await res.text();
    } catch (err) {
      lastNote = `network: ${err.name || 'error'}`;
      log(`  محاولة ${attempt}/${MAX_ATTEMPTS}: فشل الاتصال (${err.name || 'error'})`);
      await sleep(3000 * attempt);
      continue;
    }

    const ms = Date.now() - startedAt;

    if (res.status !== 200) {
      lastNote = `http-${res.status}`;
      log(`  محاولة ${attempt}/${MAX_ATTEMPTS}: رد ${res.status} (${ms}ms)`);
      // 404 معناه المنتج مش موجود أو الرابط غلط — مفيش فايدة من إعادة المحاولة
      if (res.status === 404 || res.status === 410) {
        return { status: lastNote, price: null, currency: null, title: '', note: '' };
      }
      // 503 و 429 و 500 كلهم بيعدّوا مع إعادة المحاولة
      await sleep(3000 * attempt);
      continue;
    }

    const title = extractTitle(html);

    if (looksBlocked(html) || html.length < 20000) {
      lastNote = 'blocked';
      log(`  محاولة ${attempt}/${MAX_ATTEMPTS}: أمازون رجّعت صفحة حاجز (${html.length} بايت) — إعادة محاولة`);
      await sleep(4000 * attempt);
      continue;
    }

    const found = extractPrice(html);
    if (!found) {
      lastNote = 'no-price';
      log(`  محاولة ${attempt}/${MAX_ATTEMPTS}: الصفحة جت بس مفيش سعر جواها — إعادة محاولة`);
      await sleep(3000 * attempt);
      continue;
    }

    log(`  محاولة ${attempt}/${MAX_ATTEMPTS}: نجح — ${found.price} ${found.currency} (${ms}ms)`);
    return {
      status: 'ok',
      price: found.price,
      currency: found.currency,
      title,
      note: '',
    };
  }

  // كل المحاولات خلصت. بنرجّع الحالة الأخيرة، ومن غير أي سعر مخترع.
  const status = lastNote.startsWith('http-')
    ? lastNote
    : lastNote === 'no-price'
      ? 'no-price'
      : lastNote.startsWith('network')
        ? 'error'
        : 'blocked';
  return { status, price: null, currency: null, title: '', note: lastNote };
}

// ---------- ملفات ----------

async function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function dayKey(date) {
  // اليوم بتوقيت القاهرة، عشان التاريخ يبقى طبيعي بالنسبة لحسام
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function log(msg) {
  console.log(msg);
}

// ---------- التشغيل ----------

const productsRaw = await readJson(PRODUCTS_FILE, null);
if (!Array.isArray(productsRaw) || productsRaw.length === 0) {
  console.error(`مش لاقي ${PRODUCTS_FILE} أو إنه فاضي.`);
  process.exit(1);
}

const products = productsRaw
  .filter((p) => p && p.url)
  .map((p) => ({
    id: String(p.id || p.asin || '').trim() || asinFromUrl(p.url) || p.url,
    name: String(p.name || '').trim(),
    url: String(p.url).trim(),
  }));

function asinFromUrl(url) {
  const m = String(url).match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  return m ? m[1].toUpperCase() : '';
}

log(`بفحص ${products.length} منتج...`);

const now = new Date();
const results = [];

for (const product of products) {
  log(`\n[${product.id}] ${product.name || '(بدون اسم)'}`);
  log(`  ${product.url}`);
  const r = await fetchProduct(product);
  if (r.status !== 'ok') {
    const detail = r.note && r.note !== r.status ? ` (${r.note})` : '';
    log(`  النتيجة: ${r.status}${detail} — السعر متسجل null`);
  }
  results.push({ ...product, ...r, checked_at: now.toISOString() });
  // فاصل صغير بين المنتجات عشان ميبقاش سيل طلبات
  await sleep(2000 + Math.floor(Math.random() * 2000));
}

// prices.json — آخر قراءة لكل منتج
const prices = {
  updated_at: now.toISOString(),
  source: 'amazon.eg',
  note: 'لو السعر null يبقى القراءة فشلت. راجع الحالة.',
  products: results.map((r) => ({
    id: r.id,
    name: r.name,
    url: r.url,
    title: r.title || '',
    price: r.price,
    currency: r.currency,
    status: r.status,
    note: r.note || '',
    checked_at: r.checked_at,
  })),
};
await writeFile(PRICES_FILE, JSON.stringify(prices, null, 2) + '\n');

// history.json — سجل تراكمي، من غير تكرار لنفس القراءة في نفس اليوم
const history = await readJson(HISTORY_FILE, []);
const today = dayKey(now);
let added = 0;

for (const r of results) {
  const last = [...history].reverse().find((h) => h.id === r.id);
  const sameDay = last && last.date === today;
  const sameValue = last && last.price === r.price && last.status === r.status;
  if (sameDay && sameValue) continue; // نفس القراءة النهاردة — مش بنضاعفها
  history.push({
    date: today,
    ts: r.checked_at,
    id: r.id,
    name: r.name,
    price: r.price,
    currency: r.currency,
    status: r.status,
  });
  added++;
}

await writeFile(HISTORY_FILE, JSON.stringify(history, null, 2) + '\n');

// ملخص في اللوج
log('\n===== الملخص =====');
for (const r of results) {
  const val = r.price === null ? '—' : `${r.price} ${r.currency}`;
  log(`${r.id.padEnd(12)} ${r.status.padEnd(10)} ${val}`);
}
const okCount = results.filter((r) => r.status === 'ok').length;
log(`\nنجح: ${okCount}/${results.length} — سجلات جديدة في history: ${added}`);
