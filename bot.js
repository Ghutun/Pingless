const http = require('http');
const https = require('https');

const PORT = process.env.PORT || 10000;
// Comma-separated panel URLs of every server to keep alive. Servers that no longer exist are dropped
// automatically and the account's server list is searched, so new/recreated servers get picked up too.
const SERVER_URLS = (process.env.PINGLESS_SERVER_URLS || process.env.PINGLESS_SERVER_URL ||
  'https://dash.pingless.org/server/manage?id=959c6da6&numeric=9221&mode=server,' +        // LA PEACE
  'https://dash.pingless.org/server/manage?id=29e3730f&numeric=12595&mode=server')  // bot server
  .split(',').map(u => u.trim()).filter(Boolean);
const idOf = (u) => (u.match(/[?&]id=([\w-]+)/) || [])[1] || u;
const SID = process.env.PINGLESS_SID;           // REQUIRED (set as env var, never hardcode)
const USER_ID = process.env.PINGLESS_USER_ID;   // optional
const BASE = (process.env.PANEL_BASE || 'https://dash.pingless.org').replace(/\/$/, '');
const HOST = new URL(BASE).hostname;

const RENEW_THRESHOLD_MIN = parseInt(process.env.RENEW_THRESHOLD_MIN || '60', 10); // renew when <= this many minutes left
const RENEW_COST = 500;
// If the timer can't be read but an ENABLED renew button exists, renew anyway? (risk: wasting credits)
const RENEW_IF_UNKNOWN = process.env.RENEW_IF_UNKNOWN === 'true';
// Log what would happen but never click the renew button (use with a big RENEW_THRESHOLD_MIN to test safely)
// AFK_ENABLED=false → this service does NOT sit on the AFK page; it only claims the daily reward and renews servers.
// (Pingless seems to allow only one live AFK connection per network, so run AFK on just one service.)
const AFK_ENABLED = process.env.AFK_ENABLED !== 'false';
const RENEW_DRY_RUN = process.env.RENEW_DRY_RUN === 'true';

const BROWSER_RESTART_INTERVAL = 2.5 * 60 * 60 * 1000;

// ---- Discord logging (webhook URLs are secrets → env vars only)
//   DISCORD_AFK_WEBHOOK      → #afk-logs      (AFK, rewards, coins, startup)
//   DISCORD_RENEWAL_WEBHOOK  → #renewal-log   (renewals)
//   DISCORD_WEBHOOK          → fallback: sends everything to one channel
const DISCORD_AFK_URL = process.env.DISCORD_AFK_WEBHOOK || process.env.DISCORD_WEBHOOK ||
  'https://discord.com/api/webhooks/1576214499319357681/UGhRk1jnDsz3QZ5BmKngT2fjB6RX_MVS6PhXVCTOLbpSZf_jGHOx1ofy2xuMsM529JX0';
const DISCORD_RENEW_URL = process.env.DISCORD_RENEWAL_WEBHOOK || process.env.DISCORD_WEBHOOK ||
  'https://discord.com/api/webhooks/1576214704219627561/s1051txQslKJTsa5e19j5zCgy98X2u9d8xanCO7LjGr5NjTtVJ6syMjTDnxuv-TMVbfN';
// The "[AFK] Connected | ..." status line runs every 40s; only post it to Discord this often
const AFK_DISCORD_INTERVAL_MS = parseInt(process.env.AFK_DISCORD_INTERVAL_MIN || '10', 10) * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function postWebhook(urlStr, content) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return resolve({ status: 0 }); }
    const data = JSON.stringify({ content, username: 'Pingless Bot', allowed_mentions: { parse: [] } });
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          let retry = 0;
          if (res.statusCode === 429) {
            try { retry = (JSON.parse(body).retry_after || 1) * 1000; } catch (e) { retry = 2000; }
          }
          resolve({ status: res.statusCode, retry });
        });
      }
    );
    req.on('error', () => resolve({ status: 0 }));
    req.setTimeout(10000, () => req.destroy());
    req.write(data);
    req.end();
  });
}

// Batches log lines into few messages (Discord allows ~30 requests/min per webhook, 2000 chars each)
class DiscordQueue {
  constructor(url, { send = postWebhook, delay = 600, flushAfter = 4000 } = {}) {
    this.url = url;
    this.send = send;
    this.delay = delay;
    this.flushAfter = flushAfter;
    this.buf = [];
    this.timer = null;
    this.sending = false;
  }

  push(line) {
    if (!this.url) return;
    line = String(line).replace(/```/g, "'''").slice(0, 1500);
    this.buf.push(line);
    if (this.buf.length > 300) this.buf.shift(); // never grow without bound if Discord is unreachable
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.flushAfter);
  }

  async flush() {
    this.timer = null;
    if (this.sending || !this.url) return;
    this.sending = true;
    try {
      while (this.buf.length) {
        let chunk = '';
        while (this.buf.length && chunk.length + this.buf[0].length + 1 < 1900) chunk += this.buf.shift() + '\n';
        const content = '```\n' + chunk + '```';
        let r = await this.send(this.url, content);
        if (r.status === 429) {
          await sleep(r.retry || 2000);
          r = await this.send(this.url, content);
        }
        if (this.delay) await sleep(this.delay);
      }
    } finally {
      this.sending = false;
    }
  }
}

const afkQueue = new DiscordQueue(DISCORD_AFK_URL);
const renewQueue = new DiscordQueue(DISCORD_RENEW_URL);
const AFK_TAGS = /^\[(AFK|BROWSER|REWARD|COINS|START|SERVER)\b/;
const RENEW_TAGS = /^\[(RENEW|CHECK)\b/;
let lastAfkDiscord = 0;

// opts.discord === false → console only
function log(msg, opts = {}) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
  if (opts.discord === false) return;
  const q = RENEW_TAGS.test(msg) ? renewQueue : AFK_TAGS.test(msg) ? afkQueue : null;
  if (q) q.push(`${new Date().toISOString().slice(11, 19)}Z ${msg}`);
}

let browser = null;
let context = null;
let afkPage = null;
let lastCredits = -1;
let lastSessionEarned = 0;
let disconnectStreak = 0;
let nextReloadAt = 0;
let afkLoadedAt = 0;
let wsLogCount = 0;
let accountLogged = false;
let closeLogs = 0;
let msgLogs = 0;
const redact = (t) => String(t).replace(/[A-Za-z0-9_\-+/=]{24,}/g, '…').slice(0, 220); // hide anything token-like
const afkConsole = [];          // last browser-console errors from the AFK page
const blockedSeen = new Set();  // hosts our strict AFK filter refused (a needed script might be among them)
// don't call the page 'disconnected' (or reload it) until it has had this long to connect — the live connection can take a while
const AFK_GRACE_MS = parseFloat(process.env.AFK_GRACE_SEC || '60') * 1000;
let browserStartTime = Date.now();
let checking = false;
let server = null;
let serverUrls = [...SERVER_URLS]; // replaced by auto-discovery if the configured URL stops working

// ==================== BROWSER ====================
async function initBrowser() {
  const { chromium } = require('playwright');
  log('[BROWSER] Launching...');

  if (browser) {
    try { await browser.close(); } catch (e) {}
  }

  browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-translate',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
      '--safebrowsing-disable-auto-update',
      '--disable-blink-features=AutomationControlled'
    ]
  });

  context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 720 }
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  const cookies = [{ name: 'pingless.sid', value: SID, domain: HOST, path: '/', secure: BASE.startsWith('https'), httpOnly: true }];
  if (USER_ID) cookies.push({ name: 'userId', value: USER_ID, domain: HOST, path: '/', secure: BASE.startsWith('https') });
  await context.addCookies(cookies);

  browserStartTime = Date.now();
  log('[BROWSER] Ready');
}

// ==================== AD BLOCKER ====================
// strict = true  -> AFK page: abort everything that isn't pingless/cloudflare, and force back to /afk if it leaves
// strict = false -> dashboard/panel: let scripts/styles load (so timers render), only block leaving the site
async function blockAds(page, strict = true) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    let host = '';
    try { host = new URL(request.url()).hostname.toLowerCase(); } catch (e) {}

    if (host === HOST || host === 'pingless.org' || host.endsWith('.pingless.org')) return route.continue();

    if (
      host.endsWith('cloudflare.com') ||
      host.endsWith('cloudflareinsights.com') ||
      request.url().toLowerCase().includes('cdn-cgi')
    ) {
      return route.continue();
    }

    if (!strict) {
      const isMainNav = request.isNavigationRequest() && request.frame() === page.mainFrame();
      if (isMainNav) {
        log(`[BLOCK] Blocked navigation → ${request.url()}`);
        return route.abort();
      }
      return route.continue();
    }

    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      log(`[BLOCK] Blocked navigation → ${request.url()}`);
    }
    if (host && blockedSeen.size < 40) blockedSeen.add(`${host} (${request.resourceType()})`);
    return route.abort();
  });

  if (strict) {
    page.on('framenavigated', async (frame) => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url();
      if (!url.includes('pingless.org') && !url.includes(HOST)) {
        log(`[AFK] Left site → ${url}. Forcing back...`);
        try {
          await page.goto(`${BASE}/afk`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        } catch (e) {
          log(`[AFK] Force back failed: ${e.message}`);
        }
      }
    });
  }
}

// ==================== HELPERS ====================
async function getPageState(page) {
  return await page.evaluate(() => ({
    title: document.title,
    text: document.body?.innerText?.slice(0, 40000) || '',
    url: location.href
  }));
}

function isLoginPage(state) {
  return (
    /\/(login|signin|auth)\b/i.test(state.url || '') ||
    (state.title || '').toLowerCase().includes('login') ||
    (state.text || '').includes('Sign in')
  );
}

// Wait until the page text contains something matching `regex` (JS-rendered content)
async function waitForText(page, regex, timeout = 20000) {
  try {
    await page.waitForFunction(
      ([src, flags]) => new RegExp(src, flags).test(document.body?.innerText || ''),
      [regex.source, regex.flags],
      { timeout }
    );
    return true;
  } catch (e) {
    return false;
  }
}

// Labeled patterns first. The bare "N credits" pattern comes LAST and ignores
// "500 Credits per renewal" / "0.5 credits/min" / reward amounts that aren't the balance.
function parseCredits(text) {
  const num = '([\\d,]+(?:\\.\\d+)?)';
  const patterns = [
    new RegExp(`(?:balance|total credits?|your credits?|credits? balance)[:\\s]*${num}`, 'i'),
    new RegExp(`you have\\s+${num}\\s*credits?\\b`, 'i'),
    new RegExp(`${num}\\s*credits?\\b(?!\\s*(?:\\/|per\\b))`, 'i'),
    new RegExp(`\\bcredits?\\s*:\\s*${num}\\b`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      const val = parseFloat(match[1].replace(/,/g, ''));
      if (!isNaN(val) && val >= 0 && val < 10000000) return val;
    }
  }
  return -1;
}

function logCoinChange(current) {
  if (lastCredits >= 0 && current >= 0) {
    const diff = current - lastCredits;
    if (Math.abs(diff) >= 0.5 && Math.abs(diff) < 1000) {
      log(`[COINS] ${lastCredits.toFixed(2)} → ${current.toFixed(2)} (${diff >= 0 ? '+' : ''}${diff.toFixed(2)})`);
    }
  }
  if (current >= 0) lastCredits = current;
}

function parseRewardInfo(text) {
  const available = /daily reward is available/i.test(text);
  let timer = null;
  const match = text.match(/next claim in\s*(\d{1,2}:\d{2}:\d{2})/i);
  if (match) timer = match[1];
  return { available, timer, ready: available && !timer };
}

// "1d 2h 3m", "23 hours 15 minutes", "2h", "45m", "23:15:42"  -> minutes (or null)
function parseDuration(str) {
  const clock = str.match(/\b(\d{1,3}):(\d{2}):(\d{2})\b/);
  if (clock) {
    return parseInt(clock[1], 10) * 60 + parseInt(clock[2], 10) + parseInt(clock[3], 10) / 60;
  }

  const re = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
  let total = 0;
  let found = false;
  let m;
  while ((m = re.exec(str)) !== null) {
    const n = parseFloat(m[1]);
    const u = m[2].toLowerCase();
    found = true;
    if (u.startsWith('d')) total += n * 1440;
    else if (u.startsWith('h')) total += n * 60;
    else if (u.startsWith('m')) total += n;
    else total += n / 60;
  }
  return found ? total : null;
}

// Looks ONLY at lines related to expiry (plus neighbouring lines, since label/value are often split)
function parseServerExpiry(text) {
  text = text.replace(/\bO(?=\s*h\b)/g, '0');
  // "47h 1m remaining" (works even when "remaining" is on the next line)
  const direct = text.match(/((?:\d+\s*(?:d|h|m|s)\b\s*)+)\s*remaining/i);
  const directMins = direct ? parseDuration(direct[1]) : null;
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const durKey = /(expir|remaining|time left|valid for|valid until|ends?\s+(?:in|at)|renews?\s+in)/i;
  const skip = /(daily|claim|reward|afk|every\s+\d)/i;

  let expired = false;
  let badge = false; // a standalone "Expired" / "Suspended" status badge
  let minutesLeft = null;
  let source = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (skip.test(line)) continue;

    if (line.length <= 80 && /\b(expired|suspended)\b/i.test(line) && !/\b(if|when|will|after)\b/i.test(line)) {
      expired = true;
      source = source || line;
    }

    if (/^(expired|suspended)\.?$/i.test(line)) { badge = true; expired = true; source = line; continue; }

    if (!durKey.test(line)) continue;
    const prev = !/\d/.test(line) && lines[i - 1] && !skip.test(lines[i - 1]) ? lines[i - 1] : '';
    const next = lines[i + 1] && !skip.test(lines[i + 1]) ? lines[i + 1] : '';
    const ctx = `${prev} ${line} ${next}`.trim();

    // absolute date: "Expires on Nov 2, 2026 14:00" / "Valid until 2026-11-02 14:00"
    const abs = ctx.match(/(?:expires?\s*(?:on|at)?|valid until|until|ends at)[:\s]+(.{6,40})$/i);
    if (abs && /\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\.?\s+\d{1,2}\b|\d{1,2}\/\d{1,2}\/\d{2,4}/.test(abs[1])) {
      const t = Date.parse(abs[1]);
      if (!isNaN(t)) {
        minutesLeft = (t - Date.now()) / 60000;
        source = line;
        break;
      }
    }

    const dur = parseDuration(ctx);
    if (dur !== null) {
      minutesLeft = dur;
      source = ctx;
      break;
    }
  }

  if (directMins !== null) {
    minutesLeft = directMins;
    source = direct[0].replace(/\s+/g, ' ');
  }

  return { expired, badge, minutesLeft, source };
}

function parseAFKPage(text) {
  // \bconnected\b can't match inside "Disconnected"; any "disconnected / not connected / offline" wins
  const connected =
    /\bconnected\b/i.test(text) && !/\b(?:dis-?connected|not\s+connected|offline)\b/i.test(text);

  let activeUsers = null;
  const usersMatch = text.match(/active\s*users[\s\S]{0,50}?(\d+)/i) ||
                     text.match(/(\d+)\s*active\s*users/i);
  if (usersMatch) activeUsers = parseInt(usersMatch[1]);

  let multiplier = null;
  const multiMatch = text.match(/x\s*(\d+\.\d+)/i);
  if (multiMatch) multiplier = multiMatch[1];

  let earningRate = null;
  const rateMatch = text.match(/([\d.]+)\s*credits?\s*\/\s*min/i);
  if (rateMatch) earningRate = parseFloat(rateMatch[1]);

  let nextRewardSec = null;
  const nextMatch = text.match(/next\s*reward[\s\S]{0,80}?(\d+)\s*s/i);
  if (nextMatch) nextRewardSec = parseInt(nextMatch[1]);

  let sessionEarned = 0;
  const earnedMatch = text.match(/earned[\s\S]{0,40}?([+\-]?\d+\.?\d*)\s*credits?/i);
  if (earnedMatch) sessionEarned = parseFloat(earnedMatch[1]);

  return { connected, activeUsers, multiplier, earningRate, nextRewardSec, sessionEarned };
}

// ==================== AFK ====================
// Shows what the SERVER says on the AFK live connection (a close frame carries a code + reason)
async function watchWebSocketFrames(page) {
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    cdp.on('Network.webSocketHandshakeResponseReceived', ({ response }) => {
      if (response.status !== 101) log(`[AFK] 🔌 WebSocket handshake refused → HTTP ${response.status} ${response.statusText || ''}`);
    });
    cdp.on('Network.webSocketFrameReceived', ({ response }) => {
      if (response.opcode === 8) {
        const buf = Buffer.from(response.payloadData || '', 'base64');
        const code = buf.length >= 2 ? buf.readUInt16BE(0) : null;
        const reason = buf.length > 2 ? buf.slice(2).toString('utf8') : '';
        if (closeLogs++ < 6 || closeLogs % 25 === 0) log(`[AFK] 🔌 Server CLOSED the connection → code ${code}${reason ? `, reason: "${redact(reason)}"` : ' (no reason given)'}  [#${closeLogs}]`);
      } else if (response.opcode === 1) {
        if (msgLogs++ < 6 || msgLogs % 25 === 0) log(`[AFK] 🔌 Server message: ${redact(response.payloadData)}  [#${msgLogs}]`);
      }
    });
  } catch (e) {
    log(`[AFK] (could not attach the WebSocket inspector: ${e.message})`);
  }
}

async function startAFK() {
  log('[AFK] Starting...');

  if (afkPage) {
    try { await afkPage.close(); } catch (e) {}
  }

  afkPage = await context.newPage();
  await blockAds(afkPage, true);
  await watchWebSocketFrames(afkPage);

  // What the AFK page's live connection is actually doing (query strings stripped — they can hold tokens)
  afkPage.on('websocket', (ws) => {
    let u = 'ws';
    try { const x = new URL(ws.url()); u = `${x.protocol}//${x.host}${x.pathname}`; } catch (e) {}
    if (wsLogCount++ < 3) log(`[AFK] 🔌 WebSocket opened → ${u}`);
    ws.on('close', () => { if (wsLogCount < 6) { wsLogCount++; log(`[AFK] 🔌 WebSocket closed → ${u}`); } });
    ws.on('socketerror', (e) => log(`[AFK] 🔌 WebSocket error → ${u}: ${String(e).slice(0, 120)}`));
  });
  const note = (t) => { afkConsole.push(t); if (afkConsole.length > 8) afkConsole.shift(); };
  afkPage.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') note(m.text().slice(0, 150)); });
  afkPage.on('pageerror', (e) => note(`pageerror: ${String(e.message).slice(0, 150)}`));

  const resp = await afkPage.goto(`${BASE}/afk`, {
    waitUntil: 'domcontentloaded',
    timeout: 45000
  });
  afkLoadedAt = Date.now();
  log(`[AFK] Status: ${resp ? resp.status() : 'none'}`);
  await afkPage.waitForTimeout(7000);

  const state = await getPageState(afkPage);
  log(`[AFK] Title: "${state.title}"`);

  if (isLoginPage(state)) {
    log('[AFK] ❌ NOT LOGGED IN');
    return false;
  }

  if (!accountLogged) {
    accountLogged = true;
    const head = state.text.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 14).map((l) => l.slice(0, 40));
    log(`[AFK] Account check (is this the account you expect?): ${JSON.stringify(head)}`);
  }
  const info = parseAFKPage(state.text);
  log(`[AFK] Connected: ${info.connected} | ${info.activeUsers || '?'} users | x${info.multiplier || '?'} | ${info.earningRate || '?'} c/min`);
  log('[AFK] ✅ Running 24/7');
  return true;
}

async function afkTick() {
  if (!AFK_ENABLED) return;
  try {
    if (!context) return;

    if (Date.now() - browserStartTime > BROWSER_RESTART_INTERVAL) {
      if (checking) return; // don't restart mid-renewal
      log('[BROWSER] Scheduled restart to prevent memory issues...');
      await initBrowser();
      await startAFK();
      return;
    }

    if (!afkPage || afkPage.isClosed()) {
      log('[AFK] Page closed → recreating...');
      await startAFK();
      return;
    }

    const currentUrl = afkPage.url();
    const title = await afkPage.title().catch(() => 'unknown');

    if (
      title.toLowerCase().includes('just a moment') ||
      title.toLowerCase().includes('verify') ||
      title.toLowerCase().includes('cloudflare') ||
      title.toLowerCase().includes('login') ||
      !currentUrl.includes('/afk')
    ) {
      log(`[AFK] Bad state → "${title}"`);
      await afkPage.goto(`${BASE}/afk`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await afkPage.waitForTimeout(6000);
      return;
    }

    await afkPage.evaluate(() => {
      document.dispatchEvent(new MouseEvent('mousemove', {
        clientX: Math.random() * window.innerWidth,
        clientY: Math.random() * window.innerHeight,
        bubbles: true
      }));
      window.scrollBy(0, (Math.random() - 0.5) * 30);
    });

    const state = await getPageState(afkPage);
    const info = parseAFKPage(state.text);

    if (!info.connected) {
      // Back off: reload now, then wait 2 → 5 → 10 min between forced reloads. Reloading a page every 40s can itself
      // knock another session off (if the site only allows one at a time) and just hammers the site.
      if (Date.now() < nextReloadAt) return;
      if (Date.now() - afkLoadedAt < AFK_GRACE_MS) return; // still giving the page time to connect
      disconnectStreak++;
      const scale = parseFloat(process.env.AFK_BACKOFF_SCALE || '1');
      const waits = [0, 120, 300, 600];
      const waitSec = waits[Math.min(disconnectStreak, 3)] * scale;
      nextReloadAt = Date.now() + waitSec * 1000;
      const lines = state.text.split('\n').map((l) => l.trim()).filter(Boolean);
      const at = lines.findIndex((l) => /connection\s*status/i.test(l));
      const statusArea = at >= 0 ? lines.slice(at, at + 4) : [];   // the line(s) right AFTER "Connection Status" hold the real state
      const reasons = lines.filter((l) => l.length < 140 && /(disconnect|another|already|multiple|duplicate|\bip\b|limit|error|blocked|conflict|device|network|connecting|waiting|inactive)/i.test(l)).slice(0, 6);
      let msg = `[AFK] ⚠ Detected Disconnected (#${disconnectStreak} in a row) → reloading${waitSec ? `, then waiting ${Math.round(waitSec)}s before the next forced reload` : ''}\n  Status area: ${JSON.stringify(statusArea)}\n  Other hints: ${JSON.stringify(reasons)}`;
      if (disconnectStreak === 1 || disconnectStreak === 3) {
        msg += `\n  Page text (first lines): ${JSON.stringify(lines.slice(0, 25).map((l) => l.slice(0, 70)))}`;
        msg += `\n  Browser console: ${JSON.stringify(afkConsole)}`;
        msg += `\n  Blocked by our filter: ${JSON.stringify([...blockedSeen].slice(0, 12))}`;
      }
      log(msg);
      await afkPage.goto(`${BASE}/afk`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      afkLoadedAt = Date.now();
      await afkPage.waitForTimeout(7000);
      return;
    }
    if (disconnectStreak > 0) {
      log(`[AFK] ✅ Reconnected after ${disconnectStreak} disconnect(s) in a row`);
      disconnectStreak = 0;
      nextReloadAt = 0;
    }

    let earnedThisRound = 0;
    if (info.sessionEarned > lastSessionEarned) {
      earnedThisRound = +(info.sessionEarned - lastSessionEarned).toFixed(2);
    }
    lastSessionEarned = info.sessionEarned;

    let status = `[AFK] Connected`;
    if (info.activeUsers) status += ` | ${info.activeUsers} users`;
    if (info.multiplier) status += ` | x${info.multiplier}`;
    if (info.earningRate) status += ` | ${info.earningRate} c/min`;
    if (info.nextRewardSec !== null) status += ` | Next: ${info.nextRewardSec}s`;
    status += ` | Session: +${info.sessionEarned.toFixed(2)}`;
    if (earnedThisRound > 0) status += ` | +${earnedThisRound}`;
    const toDiscord = Date.now() - lastAfkDiscord >= AFK_DISCORD_INTERVAL_MS;
    if (toDiscord) lastAfkDiscord = Date.now();
    log(status, { discord: toDiscord });
  } catch (e) {
    log(`[AFK] Error: ${e.message}`);
    try {
      await startAFK();
    } catch (e2) {
      log(`[AFK] Recovery failed: ${e2.message}`);
    }
  }
}

// ==================== REWARD ====================
async function checkReward() {
  log('[REWARD] Checking...');
  const page = await context.newPage();
  await blockAds(page, false);

  try {
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await waitForText(page, /credits?|balance|reward/i, 15000);
    await page.waitForTimeout(2000);

    const state = await getPageState(page);

    if (isLoginPage(state)) {
      log('[REWARD] ❌ NOT LOGGED IN');
      return;
    }

    const credits = parseCredits(state.text);
    logCoinChange(credits);

    const rewardInfo = parseRewardInfo(state.text);
    log(`[REWARD] Available: ${rewardInfo.available} | Timer: ${rewardInfo.timer || 'none'} | Ready: ${rewardInfo.ready}`);

    if (!rewardInfo.ready) {
      log(`[REWARD] ⏳ Not ready (Timer: ${rewardInfo.timer}), skipping`);
      return;
    }

    const selectors = [
      'button:has-text("Claim")',
      'button:has-text("Reward")',
      'button:has-text("Collect")',
      'button:has-text("150")',
      'button:has-text("Daily")'
    ];

    for (const sel of selectors) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        const btnText = (await btn.textContent().catch(() => '')).trim();
        log(`[REWARD] Clicking: "${btnText}"`);
        await btn.click();
        await page.waitForTimeout(4000);

        const after = await getPageState(page);
        const afterCredits = parseCredits(after.text);
        if (afterCredits >= 0) logCoinChange(afterCredits);

        log('[REWARD] ✅ Claimed');
        break;
      }
    }
  } catch (e) {
    log(`[REWARD] ERROR: ${e.message}`);
  } finally {
    await page.close().catch(() => {});
  }
}

// ==================== RENEWAL ====================
const RENEW_SELECTORS = [
  'button:has-text("Renew Now")',
  '[role="button"]:has-text("Renew Now")',
  'text="Renew Now"',
  'button:has-text("Renew")',
  'a:has-text("Renew Now")',
  'a:has-text("Renew")',
  'button:has-text("Restore")',
  'button:has-text("Reactivate")'
];

const CONFIRM_SELECTORS = [
  '.swal2-confirm',
  '[role="dialog"] button:has-text("Confirm")',
  '[role="dialog"] button:has-text("Renew")',
  'button:text-is("Confirm Renew")',
  'button:text-is("Confirm")',
  'button:text-is("Yes")',
  'button:text-is("OK")',
  'button:text-is("Proceed")'
];

async function findRenewButton(page) {
  for (const sel of RENEW_SELECTORS) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible().catch(() => false)) return btn;
  }
  // Fallback: the label may differ when expired ("Renew Server", "Renew for 500 credits", ...)
  const handle = await page.evaluateHandle(() => {
    const good = /renew|restore|reactivat|extend/i;
    const bad = /bypass|buy|slot|back to|server list/i;
    return [...document.querySelectorAll('button, a, [role="button"]')].find(el => {
      const t = (el.innerText || '').trim();
      return t && t.length < 60 && good.test(t) && !bad.test(t) && el.offsetParent !== null;
    }) || null;
  }).catch(() => null);
  const el = handle && handle.asElement();
  return el || null;
}

async function dismissCookieBanner(page) {
  for (const sel of ['button:has-text("Reject optional")', 'button:has-text("Accept all")']) {
    const b = page.locator(sel).first();
    if (await b.isVisible().catch(() => false)) {
      await b.click().catch(() => {});
      await page.waitForTimeout(500);
      return;
    }
  }
}

// isEnabled() only understands real <button disabled>; many UIs fake it with aria-disabled / a class
async function isReallyEnabled(btn) {
  if (!(await btn.isEnabled().catch(() => false))) return false;
  return await btn.evaluate(el => {
    const cls = (el.className && el.className.toString()) || '';
    return (
      el.getAttribute('aria-disabled') !== 'true' &&
      !/\bdisabled\b/i.test(cls) &&
      getComputedStyle(el).pointerEvents !== 'none'
    );
  }).catch(() => true);
}

async function listButtons(page) {
  const items = await page.evaluate(() =>
    [...document.querySelectorAll('button, a[role="button"], [role="button"]')]
      .map(b => {
        const t = (b.innerText || '').trim().replace(/\s+/g, ' ');
        const off = b.disabled || b.getAttribute('aria-disabled') === 'true' ? ' [disabled]' : '';
        const hid = b.getClientRects().length === 0 ? ' [hidden]' : '';
        return t + off + hid;
      })
      .filter(t => t && t.length < 60)
  ).catch(() => []);
  return [...new Set(items)].slice(0, 30);
}

// Pull out toast / error / success lines so we can see WHY a renewal failed
async function grabMessages(page) {
  const st = await getPageState(page).catch(() => ({ text: '' }));
  return st.text
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 3 && l.length < 140 && /(insufficient|not enough|failed|error|success|renewed|cannot|can't|already|too early)/i.test(l))
    .slice(0, 6);
}

async function readPanelExpiry(page) {
  await waitForText(page, /server renewal|next renewal|not found|404|sign in/i, 20000);
  await waitForText(page, /\d+\s*[dhms]\b[\s\S]{0,15}remaining|expired|suspended/i, 12000);
  await page.waitForTimeout(1000); // let countdown widgets settle
  return await parsePanelNow(page);
}

// Parses whatever the panel shows RIGHT NOW (no waiting)
async function parsePanelNow(page) {
  let state = await getPageState(page);
  const PLACEHOLDER = /\{\{\s*\w+\s*\}\}/;
  if (PLACEHOLDER.test(state.text)) {
    // give a slow page a few more seconds to fill the template in
    await page.waitForFunction(() => !/\{\{\s*\w+\s*\}\}/.test(document.body?.innerText || ''), null, { timeout: 8000 }).catch(() => {});
    state = await getPageState(page);
  }
  const unrendered = PLACEHOLDER.test(state.text); // "every {{renewal}} hours" = no data for this server
  const section = await page.evaluate(() => {
    let best = '';
    for (const el of document.querySelectorAll('div,section,aside,main')) {
      const t = el.innerText || '';
      if (/server renewal/i.test(t) && /remaining/i.test(t) && (!best || t.length < best.length)) best = t;
    }
    return best;
  }).catch(() => '');
  const hasPanel = /server renewal|next renewal/i.test(state.text) && !/404/.test(state.title) && !unrendered;
  return { state, hasPanel, unrendered, ...parseServerExpiry(section ? section + '\n' + state.text : state.text) };
}

// Finds the account's servers (used when a configured URL is stale / incomplete).
// 1) scans the raw HTML of the server list for panel URLs (hrefs, onclick handlers, data-attributes)
// 2) for any wanted server ID still missing, clicks the card that shows that ID and reads the URL it opens
async function discoverServerUrls(page, wantedIds = []) {
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await waitForText(page, /servers/i, 15000);
  const listHref = await page.evaluate(() => {
    const a = [...document.querySelectorAll('a')].find(x => /^\s*servers\s*$/i.test(x.innerText || ''));
    return a ? a.href : null;
  });
  const listUrl = listHref || `${BASE}/servers`;

  const openList = async () => {
    await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await waitForText(page, /server/i, 15000);
    await page.waitForTimeout(3000);
  };
  await openList();

  const urls = await page.evaluate(() => {
    const html = document.documentElement.outerHTML.replace(/&amp;/g, '&');
    const out = new Set();
    for (const m of html.matchAll(/\/server\/manage\?id=[\w-]+&numeric=\d+(?:&mode=\w+)?/g)) {
      out.add(location.origin + (m[0].includes('mode=') ? m[0] : m[0] + '&mode=server'));
    }
    return [...out];
  });

  for (const id of wantedIds) {
    if (urls.some(u => u.includes(`id=${id}`))) continue;
    try {
      const el = page.getByText(id).first();
      if (await el.isVisible().catch(() => false)) {
        await el.click({ timeout: 5000 });
        await page.waitForTimeout(3500);
        const u = page.url();
        if (u.includes('/server/manage') && u.includes(`id=${id}`)) {
          log(`[RENEW] Found ${id} by clicking its card → ${u}`);
          urls.push(u);
        }
        await openList();
      }
    } catch (e) {}
  }

  if (!urls.length) {
    const st = await getPageState(page);
    const hrefs = await page.evaluate(() =>
      [...new Set([...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')))].slice(0, 25)
    ).catch(() => []);
    log(`[RENEW] Server list page: ${st.url}\n  Links: ${JSON.stringify(hrefs)}\n  Text: ${JSON.stringify(st.text.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 30))}`);
  }
  return urls;
}

// ---- smarter timing: never trust a single reading ----------------------------------------------------------
const MIN_RENEW_GAP_H = parseFloat(process.env.MIN_RENEW_GAP_H || '6'); // never click twice within this many hours
const dueTrack = {};   // tag → { dueMs }  the expiry instant implied by the countdown; it only ever moves LATER (renewals)
const strikes = {};    // tag → consecutive "expiry suddenly earlier than predicted" readings
const lastRenew = {};  // tag → time of our last click
let nextCheckMs = 15 * 60 * 1000;

const fmtMin = (m) => {
  if (m === null || m === undefined) return 'unknown';
  const t = Math.max(0, Math.round(m));
  return `${Math.floor(t / 60)}h ${t % 60}m`;
};
const readingStr = (r) => (r.badge ? 'EXPIRED' : fmtMin(r.minutesLeft));
const sameReading = (a, b) =>
  !!((a.badge && b.badge) ||
    (!a.badge && !b.badge && a.minutesLeft !== null && b.minutesLeft !== null && Math.abs(a.minutesLeft - b.minutesLeft) <= 3));

// Confirms a "due" reading BEFORE spending credits: a second read after the page has settled, then a third read
// after a full reload. A widget that flashes "0h 0m" while loading can't fool all three.
async function confirmDue(page, first, tag) {
  const reads = [first];
  await page.waitForTimeout(6000);
  reads.push(await parsePanelNow(page));
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
  await readPanelExpiry(page);
  await page.waitForTimeout(6000);
  reads.push(await parsePanelNow(page));
  const ok = sameReading(reads[0], reads[1]) && sameReading(reads[1], reads[2]);
  log(`[RENEW:${tag}] 🔎 Confirmation reads: ${reads.map(readingStr).join(' → ')} → ${ok ? 'consistent' : 'INCONSISTENT'}`);
  return { ok, reads, last: reads[2] };
}

// returns: 'ok' | 'login' | 'missing' | 'unreadable' | 'blocked' | 'failed'
async function renewServer(page, url) {
  const tag = (url.match(/[?&]id=([\w-]+)/) || [])[1] || 'server';

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  const panel = await readPanelExpiry(page);
  const { state, hasPanel, expired, badge, minutesLeft, source } = panel;

  if (isLoginPage(state)) {
    log('[RENEW] ❌ NOT LOGGED IN (session cookie expired — update PINGLESS_SID)');
    return 'login';
  }
  if (!hasPanel) {
    log(panel.unrendered
      ? `[RENEW:${tag}] ❌ Panel never loaded this server's data ("{{renewal}}" placeholders) → server deleted / wrong ID`
      : `[RENEW:${tag}] ❌ No "Server Renewal" panel (title: "${state.title}", landed on: ${state.url}) → wrong/deleted server URL?`);
    return 'missing';
  }

  log(minutesLeft !== null
    ? `[RENEW:${tag}] Expired: ${expired} | Time left: ${fmtMin(minutesLeft)} | from: "${source}"`
    : `[RENEW:${tag}] Expired: ${expired} | Time left: UNKNOWN`);

  // Continuity check: the implied expiry instant is constant between renewals and only ever moves later.
  // A reading that suddenly lands EARLIER than predicted is a glitch → needs two checks in a row to be believed.
  if (minutesLeft !== null && !badge) {
    const dueMs = Date.now() + minutesLeft * 60000;
    const prev = dueTrack[tag];
    if (prev) {
      const shift = (dueMs - prev.dueMs) / 60000;
      if (Math.abs(shift) > 10) {
        log(`[RENEW:${tag}] ↔ Expiry moved ${shift > 0 ? '+' : ''}${Math.round(shift)} min since the last check${shift > 0 ? ' (renewed elsewhere?)' : ''}`);
      }
      if (shift < -10 && minutesLeft <= RENEW_THRESHOLD_MIN) {
        strikes[tag] = (strikes[tag] || 0) + 1;
        if (strikes[tag] < 2) {
          log(`[RENEW:${tag}] ⚠ Reads ${fmtMin(minutesLeft)} but the last check predicted ${fmtMin((prev.dueMs - Date.now()) / 60000)} → treating it as a glitch, re-checking in 5 min`);
          nextCheckMs = Math.min(nextCheckMs, 5 * 60000);
          return 'ok';
        }
      } else {
        strikes[tag] = 0;
      }
    }
    dueTrack[tag] = { dueMs };
  }

  // An "Expired" badge is authoritative; otherwise the countdown wins over loose "expired" text matches
  let due;
  if (badge) { due = true; log(`[RENEW:${tag}] 🔴 Server shows EXPIRED`); }
  else if (minutesLeft !== null) due = minutesLeft <= RENEW_THRESHOLD_MIN;
  else if (expired) due = true;
  else due = null;

  // poll faster only when the renewal window is close
  if (minutesLeft !== null && !badge && minutesLeft - RENEW_THRESHOLD_MIN <= 45) nextCheckMs = Math.min(nextCheckMs, 5 * 60000);

  if (due === false) {
    log(`[RENEW:${tag}] ⏳ ${(minutesLeft / 60).toFixed(1)}h left (renewing at ≤ ${(RENEW_THRESHOLD_MIN / 60).toFixed(1)}h). Skipping.`);
    return 'ok';
  }

  if (due === true) {
    const gapMs = (badge ? 0.5 : MIN_RENEW_GAP_H) * 3600e3;
    if (lastRenew[tag] && Date.now() - lastRenew[tag] < gapMs) {
      log(`[RENEW:${tag}] ⚠ Already clicked renew ${Math.round((Date.now() - lastRenew[tag]) / 60000)} min ago → not clicking again yet`);
      return 'blocked';
    }
    const conf = await confirmDue(page, panel, tag);
    if (!conf.ok) {
      log(`[RENEW:${tag}] ⚠ Readings disagree → NOT clicking (re-checking in 5 min)`);
      nextCheckMs = Math.min(nextCheckMs, 5 * 60000);
      return 'unreadable';
    }
    const last = conf.last;
    if (!(last.badge || (last.minutesLeft !== null && last.minutesLeft <= RENEW_THRESHOLD_MIN))) {
      log(`[RENEW:${tag}] ⏳ Fresh reading (${readingStr(last)}) says NOT due → no click`);
      return 'ok';
    }
    log(`[RENEW:${tag}] ✅ Confirmed due by 3 consistent readings (${conf.reads.map(readingStr).join(' → ')}; renewing at ≤ ${RENEW_THRESHOLD_MIN}m)`);
  }

  await dismissCookieBanner(page);
  const btn = await findRenewButton(page);
  const btnEnabled = btn ? await isReallyEnabled(btn) : false;

  if (due === null) {
    const dbg = state.text.split('\n').map(l => l.trim()).filter(l => /expir|renew|remain|left|valid|status|time/i.test(l)).slice(0, 15);
    log(`[RENEW:${tag}] Debug lines from panel:\n  ${dbg.join('\n  ') || '(none)'}`);
    log(`[RENEW:${tag}] Buttons on page: ${JSON.stringify(await listButtons(page))}`);
    if (RENEW_IF_UNKNOWN && btnEnabled) {
      log(`[RENEW:${tag}] ⚠ Timer unreadable but renew button is enabled → renewing (RENEW_IF_UNKNOWN=true)`);
    } else {
      log(`[RENEW:${tag}] ⚠ Could not read expiry time → skipping (send me the lines above)`);
      return 'unreadable';
    }
  }

  log(`[RENEW:${tag}] Buttons on page: ${JSON.stringify(await listButtons(page))}`);

  if (!btn) {
    log(`[RENEW:${tag}] ⚠ No renew button found on the panel`);
    return 'blocked';
  }
  if (!btnEnabled) {
    log(`[RENEW:${tag}] ⚠ Renew button is disabled → site not allowing renewal yet`);
    return 'blocked';
  }

  const btnText = (await btn.textContent().catch(() => '')).trim().replace(/\s+/g, ' ');
  if (RENEW_DRY_RUN) {
    log(`[RENEW:${tag}] 🧪 DRY RUN — would click: "${btnText}"`);
    return 'ok';
  }

  log(`[RENEW:${tag}] Clicking: "${btnText}"`);
  lastRenew[tag] = Date.now();
  await btn.click();
  await page.waitForTimeout(3000);

  for (const cs of CONFIRM_SELECTORS) {
    const cb = page.locator(cs).last();
    if (await cb.isVisible().catch(() => false)) {
      log(`[RENEW:${tag}] Confirming via ${cs}`);
      await cb.click();
      await page.waitForTimeout(3000);
      break;
    }
  }

  const msgs = await grabMessages(page);
  if (msgs.length) log(`[RENEW:${tag}] Page messages after click:\n  ${msgs.join('\n  ')}`);

  // Verify
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
  const after = await readPanelExpiry(page);
  const afterCredits = parseCredits(after.state.text);
  if (afterCredits >= 0) logCoinChange(afterCredits);

  if (after.minutesLeft !== null && after.minutesLeft > RENEW_THRESHOLD_MIN + 30) {
    log(`[RENEW:${tag}] ✅ Renewed — now ${(after.minutesLeft / 60).toFixed(1)}h left`);
    dueTrack[tag] = { dueMs: Date.now() + after.minutesLeft * 60000 };
    strikes[tag] = 0;
    return 'ok';
  }
  log(`[RENEW:${tag}] ⚠ Clicked, but renewal NOT confirmed (time left now: ${after.minutesLeft === null ? 'unknown' : (after.minutesLeft / 60).toFixed(1) + 'h'}). Not enough credits (${RENEW_COST} needed)?`);
  return 'failed';
}

async function checkRenewal() {
  log('[RENEW] Checking...');
  const page = await context.newPage();
  await blockAds(page, false);

  try {
    // Credits are informational only — they must NOT block renewal (the number is easy to mis-parse
    // and the site itself rejects the renewal if you can't afford it).
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await waitForText(page, /credits?|balance/i, 15000);
    await page.waitForTimeout(2000);

    const dashState = await getPageState(page);
    if (isLoginPage(dashState)) {
      log('[RENEW] ❌ NOT LOGGED IN (session cookie expired — update PINGLESS_SID)');
      return;
    }

    const credits = parseCredits(dashState.text);
    logCoinChange(credits);
    log(`[RENEW] Credits: ${credits >= 0 ? credits : 'unknown'}${credits >= 0 && credits < RENEW_COST ? ` (below ${RENEW_COST} — may fail)` : ''}`);

    const done = new Set();
    const dead = [];
    for (const url of serverUrls) {
      const r = await renewServer(page, url);
      if (r === 'login') return;
      if (r === 'missing') dead.push(url);
      else done.add(idOf(url));
    }

    // Some configured servers no longer exist (or none configured) → check the account's real server list
    if (dead.length || !serverUrls.length) {
      log(`[RENEW] ${dead.length} configured server(s) not found → searching your server list...`);
      const found = await discoverServerUrls(page, dead.map(idOf));
      if (!found.length) {
        log('[RENEW] ⚠ Server list search found nothing. Set PINGLESS_SERVER_URLS to your panel URL(s).');
      } else {
        log(`[RENEW] Found on account:\n  ${found.join('\n  ')}`);
        const extra = found.filter(u => !done.has(idOf(u)));
        for (const url of extra) {
          const r = await renewServer(page, url);
          if (r === 'login') return;
        }
        const keep = serverUrls.filter(u => !dead.includes(u));
        serverUrls = [...keep, ...extra].filter((u, i, a) => a.findIndex(x => idOf(x) === idOf(u)) === i);
      }
    }
  } catch (e) {
    log(`[RENEW] ERROR: ${e.message}`);
  } finally {
    await page.close().catch(() => {});
  }
}


// Render's free tier puts a web service to sleep (SIGTERM) after 15 min without inbound web traffic.
// This pings our own public URL (Render sets RENDER_EXTERNAL_URL) so the service stays awake.
// It can't WAKE a service that has already gone to sleep — for that, also add a free external monitor (e.g. UptimeRobot).
function keepAlive() {
  const target = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!target) return;
  const every = (parseFloat(process.env.KEEPALIVE_SEC || '600') || 600) * 1000;
  const ping = () => {
    try {
      const u = new URL(target);
      const req = (u.protocol === 'http:' ? http : https).get(u, (res) => res.resume());
      req.on('error', () => {});
      req.setTimeout(10000, () => req.destroy());
    } catch (e) {}
  };
  setInterval(ping, every);
  log(`[START] Keep-awake ping → ${target} every ${Math.round(every / 60000)} min`, { discord: false });
}

// ==================== MAIN ====================
async function checkAll() {
  if (checking) return log('[CHECK] Previous check still running, skipping');
  checking = true;
  nextCheckMs = 15 * 60 * 1000;
  log('--- CHECK ---');
  try {
    await checkReward();
    await checkRenewal();
  } catch (e) {
    log(`[CHECK] Error: ${e.message}`);
  } finally {
    checking = false;
  }
  log('--- END ---');
}

async function main() {
  log(`[START] 🚀 Pingless bot v19 online (renew ≤ ${RENEW_THRESHOLD_MIN}min${RENEW_DRY_RUN ? ', DRY RUN' : ''})`);
  log(`[START] Discord logging → afk-logs: ${DISCORD_AFK_URL ? 'ON' : 'off'} | renewal-log: ${DISCORD_RENEW_URL ? 'ON' : 'off'}`, { discord: false });
  log(`[START] Config → session cookie: ${SID ? 'set' : 'MISSING'} | userId cookie: ${USER_ID ? 'set' : 'MISSING (set PINGLESS_USER_ID to THIS account\'s userId cookie)'}`);
  await initBrowser();

  if (!AFK_ENABLED) log('[AFK] AFK is switched OFF on this service (AFK_ENABLED=false) → only daily reward + renewals run here');
  const ok = AFK_ENABLED ? await startAFK() : true;
  if (!ok) {
    log('[START] Login failed → retry in 5 min');
    setTimeout(main, 5 * 60 * 1000);
    return;
  }

  const loop = async () => {
    await checkAll();
    log(`[CHECK] Next check in ${Math.round(nextCheckMs / 60000)} min`, { discord: false });
    setTimeout(loop, nextCheckMs);
  };
  loop();
}

if (require.main === module) {
  if (!SID) {
    console.error('Missing PINGLESS_SID environment variable (your pingless.sid cookie value).');
    process.exit(1);
  }
  server = http.createServer((q, s) => s.end('alive'));
  server.listen(PORT, () => log(`[SERVER] listening on ${PORT}`));
  keepAlive();
  setInterval(afkTick, (parseInt(process.env.AFK_TICK_SEC || '40', 10) || 40) * 1000);
  main();

  process.on('unhandledRejection', (e) => log(`[START] ❌ Unhandled error: ${e && e.message ? e.message : e}`));
  process.on('uncaughtException', (e) => log(`[START] ❌ Uncaught exception: ${e && e.message ? e.message : e}`));

  process.on('SIGTERM', async () => {
    log('[START] 🛑 SIGTERM received — shutting down');
    if (browser) await browser.close().catch(() => {});
    await Promise.all([afkQueue.flush(), renewQueue.flush()]).catch(() => {});
    server.close(() => process.exit(0));
  });
}

module.exports = { parseServerExpiry, parseDuration, parseCredits, DiscordQueue, sameReading, fmtMin, parseAFKPage };
