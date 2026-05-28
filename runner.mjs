// MIAOAI grandchild runner via cloakbrowser + Webshare proxy rotation.
// N parents × M children registrations, sequential per worker, fresh
// browser context per wallet, multi-pool quota fail-over.
//
// Env:
//   PARENT_STATE_FILE       path to parents JSON  ({ processed: { addr: { myRef } } })
//   GRANDCHILDREN_FILE      path to children JSON ([{ label, address }, ...])
//   STATE_FILE              path to runner state JSON (auto-created)
//   PROXY_POOLS_DIR         dir containing proxy pool .txt files (Webshare format)
//   TG_BOT, TG_CHAT         optional Telegram notify
//   PER_PARENT              children per parent (default 100)
//   CONCURRENCY             workers (default 1; >1 = parallel browsers)
//   INTER_MIN_MS, INTER_MAX_MS  inter-wallet jitter

import { launch } from 'cloakbrowser';
import https from 'https';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// ─── Env ────────────────────────────────────────────────────
const HOME = process.env.HOME_DIR || process.cwd();
const PARENT_STATE_FILE   = process.env.PARENT_STATE_FILE   || path.join(HOME, 'parents.json');
const GRANDCHILDREN_FILE  = process.env.GRANDCHILDREN_FILE  || path.join(HOME, 'children.json');
const STATE_FILE          = process.env.STATE_FILE          || path.join(HOME, 'runner_state.json');
const PROXY_POOLS_DIR     = process.env.PROXY_POOLS_DIR     || path.join(HOME, 'proxies');

const TG_BOT  = process.env.TG_BOT  || '';
const TG_CHAT = process.env.TG_CHAT || '';

const PER_PARENT  = parseInt(process.env.PER_PARENT  || '100', 10);
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '1', 10);
const INTER_MIN_MS = parseInt(process.env.INTER_MIN_MS || '10000', 10);
const INTER_MAX_MS = parseInt(process.env.INTER_MAX_MS || '25000', 10);
const HARD_TIMEOUT_MS = parseInt(process.env.HARD_TIMEOUT_MS || '180000', 10);

// ─── Proxy pool loader ──────────────────────────────────────
// Loads every *.txt file in PROXY_POOLS_DIR.
// Each file = one pool. Lines: host:port:user:pass
// Sorted alphabetically — name files like `01-active.txt`, `02-fallback.txt`.
function loadProxyPools(dir) {
  if (!fs.existsSync(dir)) {
    console.error(`PROXY_POOLS_DIR not found: ${dir}`);
    process.exit(1);
  }
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.txt')).sort();
  if (!files.length) {
    console.error(`No *.txt proxy files in ${dir}`);
    process.exit(1);
  }
  const pools = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const list = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
      const [host, port, user, pass] = line.split(':');
      if (!host || !port || !user || !pass) return null;
      return `http://${user}:${pass}@${host}:${port}`;
    }).filter(Boolean);
    if (list.length) pools.push({ name: f.replace(/\.txt$/, ''), proxies: list });
  }
  return pools;
}

const POOLS = loadProxyPools(PROXY_POOLS_DIR);
let activePoolIdx = 0;
let PROXIES = POOLS[activePoolIdx].proxies;
console.log(`loaded ${POOLS.length} pool(s): ${POOLS.map(p => `${p.name}(${p.proxies.length})`).join(', ')}`);

// ─── Helpers ────────────────────────────────────────────────
const sleep  = (ms) => new Promise(r => setTimeout(r, ms));
const jitter = (a, b) => Math.floor(Math.random() * (b - a) + a);

function tgSend(text) {
  if (!TG_BOT || !TG_CHAT) return Promise.resolve();
  return new Promise((resolve) => {
    const data = JSON.stringify({ chat_id: TG_CHAT, text, parse_mode: 'HTML', disable_web_page_preview: true });
    const r = https.request({
      hostname: 'api.telegram.org', path: `/bot${TG_BOT}/sendMessage`, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => { res.on('data', () => {}); res.on('end', () => resolve()); });
    r.on('error', () => resolve());
    r.setTimeout(8000, () => { r.destroy(); resolve(); });
    r.write(data); r.end();
  });
}

// ─── Pool health check + auto-rotate ────────────────────────
async function poolHealthCheck(currentProxy) {
  return new Promise((resolve) => {
    const auth = currentProxy.split('@')[0].replace('http://', '');
    const host = currentProxy.split('@')[1];
    const [proxyHost, proxyPort] = host.split(':');
    const proxyAuthB64 = Buffer.from(auth).toString('base64');
    const r = https.request({
      host: proxyHost, port: proxyPort, method: 'CONNECT', path: 'api.ipify.org:443',
      headers: { 'Proxy-Authorization': `Basic ${proxyAuthB64}` },
      timeout: 8000,
    }, (res) => { resolve(res.statusCode === 200); });
    r.on('connect', (res) => resolve(res.statusCode === 200));
    r.on('error', () => resolve(false));
    r.on('timeout', () => { r.destroy(); resolve(false); });
    r.end();
  });
}

async function rotatePoolIfDead() {
  const samples = PROXIES.slice(0, 2);
  const results = await Promise.all(samples.map(p => poolHealthCheck(p)));
  if (results.every(r => !r) && activePoolIdx + 1 < POOLS.length) {
    activePoolIdx++;
    PROXIES = POOLS[activePoolIdx].proxies;
    const msg = `🔁 Pool ${POOLS[activePoolIdx - 1].name} dead, switching to ${POOLS[activePoolIdx].name}`;
    console.log(msg);
    tgSend(msg).catch(() => {});
    return true;
  }
  return false;
}

// ─── State ──────────────────────────────────────────────────
function loadState() {
  if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  return { processed: {} };
}
let stateRef = loadState();
function saveState() { fs.writeFileSync(STATE_FILE, JSON.stringify(stateRef)); }

const parentProgress = {};
function bumpParent(refCode, ok) {
  const p = parentProgress[refCode] = parentProgress[refCode] || { ok: 0, fail: 0 };
  ok ? p.ok++ : p.fail++;
  return p;
}

// ─── Build pair list ────────────────────────────────────────
const PARENT_STATE  = JSON.parse(fs.readFileSync(PARENT_STATE_FILE, 'utf8'));
const GRANDCHILDREN = JSON.parse(fs.readFileSync(GRANDCHILDREN_FILE, 'utf8'));

const PARENT_REFS = [];
for (const [addr, rec] of Object.entries(PARENT_STATE.processed || {})) {
  if (rec && rec.myRef) PARENT_REFS.push({ address: addr, ref: rec.myRef });
}

const pairs = [];
let pool = 0;
for (let p = 0; p < PARENT_REFS.length; p++) {
  for (let c = 0; c < PER_PARENT; c++) {
    const child = GRANDCHILDREN[pool++];
    if (!child) { console.error(`Not enough children: need ${PARENT_REFS.length * PER_PARENT}, have ${GRANDCHILDREN.length}`); process.exit(1); }
    pairs.push({ label: child.label, addr: child.address, refCode: PARENT_REFS[p].ref });
  }
}
const todo = pairs.filter(p => !(stateRef.processed[p.addr]?.ok));

for (const v of Object.values(stateRef.processed)) {
  if (!v || typeof v !== 'object' || !v.parentRef) continue;
  bumpParent(v.parentRef, !!v.ok);
}

console.log(`parents: ${PARENT_REFS.length}, pairs: ${pairs.length}, todo: ${todo.length}`);
console.log(`workers: ${CONCURRENCY}, proxies in active pool: ${PROXIES.length}`);

// ─── Worker ─────────────────────────────────────────────────
let cursor = 0;
const requeueStack = [];
function nextPair() {
  if (requeueStack.length) return requeueStack.shift();
  if (cursor >= todo.length) return null;
  return todo[cursor++];
}
function requeue(pair) { requeueStack.push(pair); }

async function processOne(page, pair) {
  const browserId = 'bid_' + crypto.randomBytes(8).toString('hex');

  await page.goto(`https://game.basedcat.fun/share?ref=${pair.refCode}&v=invite-share-3`, { waitUntil: 'networkidle', timeout: 90_000 });
  await sleep(jitter(3000, 6000));

  const reg = await page.evaluate(async ({ wallet, refCode, browserId }) => {
    try {
      const r = await fetch('/api/game/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ wallet, referralCode: refCode, browserId }),
      });
      const text = await r.text();
      let body; try { body = JSON.parse(text); } catch { body = text; }
      return { status: r.status, body };
    } catch (e) { return { error: e.message }; }
  }, { wallet: pair.addr, refCode: pair.refCode, browserId });

  if (reg.error) return { ok: false, reason: 'register_error', error: reg.error };
  if (reg.status !== 200) return { ok: false, reason: 'register_status', status: reg.status, body: JSON.stringify(reg.body).slice(0, 200) };
  if (reg.body?.captcha?.required) return { ok: false, reason: 'captcha' };

  const sessionId = reg.body.sessionId;
  if (!sessionId) return { ok: false, reason: 'no_session' };

  const durationMs = jitter(28_000, 32_500);
  const score = jitter(800, 8500);
  const collected = Math.floor(score / 100);
  const avoided = jitter(15, 60);
  const livesRemaining = jitter(0, 3);
  await sleep(jitter(8_000, 18_000));

  const sc = await page.evaluate(async ({ wallet, sessionId, score, durationMs, collected, avoided, livesRemaining }) => {
    try {
      const r = await fetch('/api/scores', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ wallet, sessionId, score, durationMs, collected, avoided, livesRemaining }),
      });
      const text = await r.text();
      let body; try { body = JSON.parse(text); } catch { body = text; }
      return { status: r.status, body };
    } catch (e) { return { error: e.message }; }
  }, { wallet: pair.addr, sessionId, score, durationMs, collected, avoided, livesRemaining });

  if (sc.error) return { ok: false, reason: 'score_error', error: sc.error };
  if (sc.status !== 200) return { ok: false, reason: 'score_status', status: sc.status, body: JSON.stringify(sc.body).slice(0, 200), sessionId };

  return { ok: true, sessionId, score };
}

async function worker(workerId, _allProxies) {
  let allProxies = _allProxies;
  let proxyIdx = (workerId - 1) % allProxies.length;
  let consecutiveFails = 0;

  while (true) {
    const pair = nextPair();
    if (!pair) break;

    const proxyUrl = allProxies[proxyIdx];
    const proxyHost = proxyUrl.split('@')[1];
    const t0 = Date.now();
    let browser = null, result;

    let timedOut = false;
    const timeoutP = new Promise((_, rej) =>
      setTimeout(() => { timedOut = true; rej(new Error(`HARD_TIMEOUT_${HARD_TIMEOUT_MS}ms`)); }, HARD_TIMEOUT_MS)
    );
    try {
      const work = (async () => {
        browser = await launch({
          headless: true, humanize: true, proxy: proxyUrl,
          args: ['--no-sandbox', '--fingerprint-webrtc-ip=auto'],
        });
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        return await processOne(page, pair);
      })();
      result = await Promise.race([work, timeoutP]);
    } catch (e) {
      result = { ok: false, reason: timedOut ? 'hard_timeout' : 'exception', error: e.message };
    } finally {
      try { await browser?.close(); } catch {}
      if (timedOut && browser?.process?.()) { try { browser.process().kill('SIGKILL'); } catch {} }
    }
    const dt = ((Date.now() - t0) / 1000).toFixed(1);

    stateRef.processed[pair.addr] = { ...result, parentRef: pair.refCode, label: pair.label };
    saveState();

    if (result.ok) {
      consecutiveFails = 0;
      const p = bumpParent(pair.refCode, true);
      console.log(`[w${workerId}/${proxyHost}] ✓ ${pair.label} ${pair.refCode} ${p.ok}/${PER_PARENT} (${dt}s)`);
      tgSend(`✅ ${pair.refCode} <b>${p.ok}/${PER_PARENT}</b>\n<code>${pair.label}</code> ${pair.addr.slice(0, 10)}…`).catch(() => {});
    } else {
      consecutiveFails++;
      bumpParent(pair.refCode, false);
      console.log(`[w${workerId}/${proxyHost}] ✗ ${pair.label} reason=${result.reason} (${dt}s)`);
      proxyIdx = (proxyIdx + 1) % allProxies.length;
      requeue(pair);
      delete stateRef.processed[pair.addr];
      saveState();
      if (consecutiveFails >= 5) {
        const rotated = await rotatePoolIfDead();
        if (rotated) {
          console.log(`[w${workerId}] resumed on pool ${POOLS[activePoolIdx].name}`);
          allProxies = PROXIES;
          proxyIdx = 0;
          consecutiveFails = 0;
          continue;
        }
        const back = jitter(30_000, 60_000);
        console.log(`[w${workerId}] 5 fails in row, sleeping ${(back / 1000) | 0}s`);
        await sleep(back);
        consecutiveFails = 0;
      }
    }

    await sleep(jitter(INTER_MIN_MS, INTER_MAX_MS));
  }
  console.log(`[w${workerId}] done`);
}

// ─── Boot ───────────────────────────────────────────────────
(async () => {
  if (todo.length === 0) { console.log('nothing to do'); return; }
  await tgSend(`🚀 MIAOAI runner START\nremaining: ${todo.length}/${pairs.length}\nworkers: ${CONCURRENCY}`);

  const workers = [];
  for (let i = 0; i < CONCURRENCY; i++) workers.push(worker(i + 1, PROXIES));
  await Promise.all(workers);

  const ok = Object.values(stateRef.processed).filter(v => v.ok).length;
  const fail = Object.values(stateRef.processed).filter(v => v && v.ok === false).length;
  console.log(`\n=== DONE === ok=${ok} fail=${fail} of ${pairs.length}`);
  await tgSend(`🏁 MIAOAI runner DONE\nok: ${ok}/${pairs.length}\nfail: ${fail}`);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
