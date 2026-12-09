const http = require('http');
const https = require('https');

const PORT = process.env.PORT || 10000;
const SID = process.env.PINGLESS_SID;
const USER_ID = process.env.PINGLESS_USER_ID || '1193579943444103198';
const BASE = (process.env.PANEL_BASE || 'https://dash.pingless.org').replace(/\/$/, '');
const AFK_URL = `${BASE}/account/afk`;
const HOST = new URL(BASE).hostname;

const AFK_ENABLED = process.env.AFK_ENABLED !== 'false';
const BROWSER_RESTART_INTERVAL = 2.5 * 60 * 60 * 1000;

const DISCORD_AFK_URL =
  process.env.DISCORD_AFK_WEBHOOK ||
  process.env.DISCORD_WEBHOOK ||
  '';

const AFK_DISCORD_INTERVAL_MS =
  parseInt(process.env.AFK_DISCORD_INTERVAL_MIN || '10', 10) * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function postWebhook(urlStr, content) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      return resolve({ status: 0 });
    }

    const data = JSON.stringify({
      content,
      username: 'Pingless Bot #2',
      allowed_mentions: { parse: [] }
    });

    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }
    }, (res) => {
      let body = '';

      res.on('data', (c) => body += c);

      res.on('end', () => {
        let retry = 0;

        if (res.statusCode === 429) {
          try {
            retry = (JSON.parse(body).retry_after || 1) * 1000;
          } catch (e) {
            retry = 2000;
          }
        }

        resolve({ status: res.statusCode, retry });
      });
    });

    req.on('error', () => resolve({ status: 0 }));
    req.setTimeout(10000, () => req.destroy());
    req.write(data);
    req.end();
  });
}

class DiscordQueue {
  constructor(url, {
    send = postWebhook,
    delay = 600,
    flushAfter = 4000
  } = {}) {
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

    if (this.buf.length > 300) this.buf.shift();

    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushAfter);
    }
  }

  async flush() {
    this.timer = null;

    if (this.sending || !this.url) return;

    this.sending = true;

    try {
      while (this.buf.length) {
        let chunk = '';

        while (
          this.buf.length &&
          chunk.length + this.buf[0].length + 1 < 1900
        ) {
          chunk += this.buf.shift() + '\n';
        }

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

const AFK_TAGS = /^\[(AFK|BROWSER|REWARD|COINS|START|SERVER)\b/;

let lastAfkDiscord = 0;

function log(msg, opts = {}) {
  console.log(`[${new Date().toISOString()}] ${msg}`);

  if (opts.discord === false) return;

  const q = AFK_TAGS.test(msg) ? afkQueue : null;

  if (q) {
    q.push(`${new Date().toISOString().slice(11, 19)}Z ${msg}`);
  }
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
let afkStateLogs = 0;

const redact = (t) =>
  String(t).replace(/[A-Za-z0-9_\-+/=]{24,}/g, '…').slice(0, 220);

const afkConsole = [];
const blockedSeen = new Set();

const AFK_GRACE_MS =
  parseFloat(process.env.AFK_GRACE_SEC || '60') * 1000;

let browserStartTime = Date.now();
let server = null;

// ==================== BROWSER ====================

async function initBrowser() {
  const { chromium } = require('playwright');

  log('[BROWSER] Launching...');

  if (browser) {
    try {
      await browser.close();
    } catch (e) {}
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
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    viewport: {
      width: 1280,
      height: 720
    }
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined
    });
  });

  const cookies = [{
    name: 'pingless.sid',
    value: SID,
    domain: HOST,
    path: '/',
    secure: BASE.startsWith('https'),
    httpOnly: true
  }];

  if (USER_ID) {
    cookies.push({
      name: 'userId',
      value: USER_ID,
      domain: HOST,
      path: '/',
      secure: BASE.startsWith('https')
    });
  }

  await context.addCookies(cookies);

  browserStartTime = Date.now();

  log('[BROWSER] Ready');
}

// ==================== AD BLOCKER ====================

async function blockAds(page, strict = true) {
  await page.route('**/*', async (route) => {
    const request = route.request();

    let host = '';

    try {
      host = new URL(request.url()).hostname.toLowerCase();
    } catch (e) {}

    if (
      host === HOST ||
      host === 'pingless.org' ||
      host.endsWith('.pingless.org')
    ) {
      return route.continue();
    }

    if (
      host.endsWith('cloudflare.com') ||
      host.endsWith('cloudflareinsights.com') ||
      request.url().toLowerCase().includes('cdn-cgi')
    ) {
      return route.continue();
    }

    if (!strict) {
      const isMainNav =
        request.isNavigationRequest() &&
        request.frame() === page.mainFrame();

      if (isMainNav) {
        log(`[BLOCK] Blocked navigation → ${request.url()}`);
        return route.abort();
      }

      return route.continue();
    }

    if (
      request.isNavigationRequest() &&
      request.frame() === page.mainFrame()
    ) {
      log(`[BLOCK] Blocked navigation → ${request.url()}`);
    }

    if (host && blockedSeen.size < 40) {
      blockedSeen.add(`${host} (${request.resourceType()})`);
    }

    return route.abort();
  });

  if (strict) {
    page.on('framenavigated', async (frame) => {
      if (frame !== page.mainFrame()) return;

      const url = frame.url();

      if (!url.includes('pingless.org') && !url.includes(HOST)) {
        log(`[AFK] Left site → ${url}. Forcing back...`);

        try {
          await page.goto(AFK_URL, {
            waitUntil: 'domcontentloaded',
            timeout: 30000
          });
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

async function waitForText(page, regex, timeout = 20000) {
  try {
    await page.waitForFunction(
      ([src, flags]) =>
        new RegExp(src, flags).test(document.body?.innerText || ''),
      [regex.source, regex.flags],
      { timeout }
    );

    return true;
  } catch (e) {
    return false;
  }
}

function parseCredits(text) {
  const num = '([\\d,]+(?:\\.\\d+)?)';

  const patterns = [
    new RegExp(
      `(?:balance|total credits?|your credits?|credits? balance)[:\\s]*${num}`,
      'i'
    ),
    new RegExp(`you have\\s+${num}\\s*credits?\\b`, 'i'),
    new RegExp(`${num}\\s*credits?\\b(?!\\s*(?:\\/|per\\b))`, 'i'),
    new RegExp(`\\bcredits?\\s*:\\s*${num}\\b`, 'i')
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match) {
      const val = parseFloat(match[1].replace(/,/g, ''));

      if (!isNaN(val) && val >= 0 && val < 10000000) {
        return val;
      }
    }
  }

  return -1;
}

function logCoinChange(current) {
  if (lastCredits >= 0 && current >= 0) {
    const diff = current - lastCredits;

    if (Math.abs(diff) >= 0.5 && Math.abs(diff) < 1000) {
      log(
        `[COINS] ${lastCredits.toFixed(2)} → ${current.toFixed(2)} (${diff >= 0 ? '+' : ''}${diff.toFixed(2)})`
      );
    }
  }

  if (current >= 0) lastCredits = current;
}

function parseAFKPage(text) {
  const connected =
    /\bconnected\b/i.test(text) &&
    !/\b(?:dis-?connected|not\s+connected|offline)\b/i.test(text);

  let activeUsers = null;

  const usersMatch =
    text.match(/active\s*users[\s\S]{0,50}?(\d+)/i) ||
    text.match(/(\d+)\s*active\s*users/i);

  if (usersMatch) {
    activeUsers = parseInt(usersMatch[1]);
  }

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

  const earnedMatch =
    text.match(/earned[\s\S]{0,40}?([+\-]?\d+\.?\d*)\s*credits?/i);

  if (earnedMatch) sessionEarned = parseFloat(earnedMatch[1]);

  return {
    connected,
    activeUsers,
    multiplier,
    earningRate,
    nextRewardSec,
    sessionEarned
  };
}

// ==================== PRESENCE VERIFICATION (AUTO-SOLVE) ====================

let lastPresenceChallenge = '';
let lastPresenceAnsweredAt = 0;

function safeEvalArithmetic(expr) {
  // Only allow simple arithmetic: numbers and + - * / x × ÷
  const cleaned = expr
    .replace(/[x×]/gi, '*')
    .replace(/÷/g, '/')
    .replace(/\s+/g, '');

  if (!/^[-+]?\d+([+\-*/][-+]?\d+)*$/.test(cleaned)) {
    return null; // not a safe expression
  }

  try {
    // Use Function constructor instead of eval for slightly safer evaluation
    const result = Function(`"use strict"; return (${cleaned})`)();
    if (typeof result === 'number' && Number.isFinite(result)) {
      // Return whole number if it's close to integer
      return Math.abs(result - Math.round(result)) < 1e-9
        ? Math.round(result)
        : result;
    }
  } catch (e) {}
  return null;
}

async function detectPresenceVerification(page) {
  const text = await page.locator('body').innerText().catch(() => '');
  const normalized = text.replace(/\s+/g, ' ').trim();

  // Look for the question
  const questionMatch = normalized.match(
    /What is\s+([-+]?\d+(?:\s*[+*/x×÷-]\s*[-+]?\d+){1,3})\s*\?/i
  );

  const hasChallenge =
    /Presence Verification|Arithmetic Check/i.test(normalized) &&
    !!questionMatch;

  if (!hasChallenge) {
    lastPresenceChallenge = '';
    return false;
  }

  const fullQuestion = questionMatch[0].slice(0, 180);
  const expression = questionMatch[1].trim();

  // Avoid answering the same challenge repeatedly
  if (fullQuestion === lastPresenceChallenge && Date.now() - lastPresenceAnsweredAt < 25000) {
    return true;
  }

  lastPresenceChallenge = fullQuestion;

  const answer = safeEvalArithmetic(expression);

  if (answer === null) {
    log(`[AFK] ⚠ PRESENCE VERIFICATION – could not parse: ${fullQuestion}`);
    return true;
  }

  log(`[AFK] 🧮 Solving Presence Verification: ${expression} = ${answer}`);

  try {
    // Find the input field (placeholder "Enter whole number")
    const input = page.locator(
      'input[placeholder*="whole number" i], input[placeholder*="answer" i], input[type="number"], input[type="text"]'
    ).first();

    await input.waitFor({ state: 'visible', timeout: 5000 });
    await input.fill('');               // clear first
    await input.type(String(answer), { delay: 40 });

    // Click the Submit Answer button
    const submitBtn = page.locator(
      'button:has-text("Submit Answer"), button:has-text("Submit"), button[type="submit"]'
    ).first();

    await submitBtn.waitFor({ state: 'visible', timeout: 4000 });
    await submitBtn.click();

    lastPresenceAnsweredAt = Date.now();
    log(`[AFK] ✅ Presence Verification answered with ${answer}`);

    // Small wait so the page can process the answer
    await page.waitForTimeout(2500);
  } catch (err) {
    log(`[AFK] ❌ Failed to submit Presence Verification answer: ${err.message}`);
  }

  return true;
}

// ==================== AFK ====================

async function watchWebSocketFrames(page) {
  try {
    const cdp = await context.newCDPSession(page);

    await cdp.send('Network.enable');

    cdp.on(
      'Network.webSocketHandshakeResponseReceived',
      ({ response }) => {
        if (response.status !== 101) {
          log(
            `[AFK] 🔌 WebSocket handshake refused → HTTP ${response.status} ${response.statusText || ''}`
          );
        }
      }
    );

    cdp.on('Network.webSocketFrameReceived', ({ response }) => {
      if (response.opcode === 8) {
        const buf = Buffer.from(
          response.payloadData || '',
          'base64'
        );

        const code = buf.length >= 2
          ? buf.readUInt16BE(0)
          : null;

        const reason = buf.length > 2
          ? buf.slice(2).toString('utf8')
          : '';

        if (closeLogs++ < 6 || closeLogs % 25 === 0) {
          log(
            `[AFK] 🔌 Server CLOSED the connection → code ${code}${reason ? `, reason: "${redact(reason)}` : ' (no reason given)'} [#${closeLogs}]`
          );
        }
      } else if (response.opcode === 1) {
        let type = '';

        try {
          type = JSON.parse(response.payloadData).type || '';
        } catch (e) {}

        if (type === 'afk_state') {
          if (afkStateLogs++ < 2) {
            log(
              `[AFK] 🔌 Server message: ${redact(response.payloadData)}`
            );
          }
        } else if (msgLogs++ < 20) {
          log(
            `[AFK] 🔌 Server message: ${redact(response.payloadData)} [#${msgLogs}]`
          );
        }
      }
    });
  } catch (e) {
    log(`[AFK] (could not attach the WebSocket inspector: ${e.message})`);
  }
}

async function startAFK() {
  log('[AFK] Starting...');

  if (afkPage) {
    try {
      await afkPage.close();
    } catch (e) {}
  }

  afkPage = await context.newPage();

  await blockAds(afkPage, true);
  await watchWebSocketFrames(afkPage);

  afkPage.on('websocket', (ws) => {
    let u = 'ws';

    try {
      const x = new URL(ws.url());
      u = `${x.protocol}//${x.host}${x.pathname}`;
    } catch (e) {}

    if (wsLogCount++ < 3) {
      log(`[AFK] 🔌 WebSocket opened → ${u}`);
    }

    ws.on('close', () => {
      if (wsLogCount < 6) {
        wsLogCount++;
        log(`[AFK] 🔌 WebSocket closed → ${u}`);
      }
    });

    ws.on('socketerror', (e) => {
      log(`[AFK] 🔌 WebSocket error → ${u}: ${String(e).slice(0, 120)}`);
    });
  });

  const note = (t) => {
    afkConsole.push(t);
    if (afkConsole.length > 8) afkConsole.shift();
  };

  afkPage.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      note(m.text().slice(0, 150));
    }
  });

  afkPage.on('pageerror', (e) => {
    note(`pageerror: ${String(e.message).slice(0, 150)}`);
  });

  const resp = await afkPage.goto(AFK_URL, {
    waitUntil: 'domcontentloaded',
    timeout: 45000
  });

  afkLoadedAt = Date.now();

  log(`[AFK] Status: ${resp ? resp.status() : 'none'}`);

  await afkPage.waitForTimeout(7000);

  const state = await getPageState(afkPage);

  log(`[AFK] Title: "${state.title}"`);

  await detectPresenceVerification(afkPage);

  if (isLoginPage(state)) {
    log('[AFK] ❌ NOT LOGGED IN');
    return false;
  }

  if (!accountLogged) {
    accountLogged = true;

    const head = state.text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 14)
      .map((l) => l.slice(0, 40));

    log(
      `[AFK] Account check: ${JSON.stringify(head)}`
    );
  }

  const info = parseAFKPage(state.text);

  log(
    `[AFK] Connected: ${info.connected} | ${info.activeUsers || '?'} users | x${info.multiplier || '?'} | ${info.earningRate || '?'} c/min`
  );

  log('[AFK] ✅ Running 24/7');

  return true;
}

async function afkTick() {
  if (!AFK_ENABLED) return;

  try {
    if (!context) return;

    if (Date.now() - browserStartTime > BROWSER_RESTART_INTERVAL) {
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

    if (await detectPresenceVerification(afkPage)) return;

    if (
      title.toLowerCase().includes('just a moment') ||
      title.toLowerCase().includes('verify') ||
      title.toLowerCase().includes('cloudflare') ||
      title.toLowerCase().includes('login') ||
      !currentUrl.includes('/account/afk')
    ) {
      log(`[AFK] Bad state → "${title}"`);

      await afkPage.goto(AFK_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 45000
      });

      await afkPage.waitForTimeout(6000);

      return;
    }

    await afkPage.evaluate(() => {
      document.dispatchEvent(
        new MouseEvent('mousemove', {
          clientX: Math.random() * window.innerWidth,
          clientY: Math.random() * window.innerHeight,
          bubbles: true
        })
      );

      window.scrollBy(0, (Math.random() - 0.5) * 30);
    });

    const state = await getPageState(afkPage);
    const info = parseAFKPage(state.text);

    if (!info.connected) {
      if (Date.now() < nextReloadAt) return;

      if (Date.now() - afkLoadedAt < AFK_GRACE_MS) return;

      disconnectStreak++;

      const scale = parseFloat(
        process.env.AFK_BACKOFF_SCALE || '1'
      );

      const waits = [0, 120, 300, 600, 1800];

      const waitSec = waits[
        Math.min(disconnectStreak, 4)
      ] * scale;

      nextReloadAt = Date.now() + waitSec * 1000;

      const lines = state.text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      const at = lines.findIndex(
        (l) => /connection\s*status/i.test(l)
      );

      const statusArea = at >= 0
        ? lines.slice(at, at + 4)
        : [];

      const reasons = lines
        .filter((l) =>
          l.length < 140 &&
          /(disconnect|another|already|multiple|duplicate|\bip\b|limit|error|blocked|conflict|device|network|connecting|waiting|inactive)/i.test(l)
        )
        .slice(0, 6);

      let msg =
        `[AFK] ⚠ Detected Disconnected (#${disconnectStreak} in a row) → reloading` +
        `${waitSec ? `, then waiting ${Math.round(waitSec)}s before the next forced reloa` : ''}\n` +
        `Status area: ${JSON.stringify(statusArea)}\n` +
        `Other hints: ${JSON.stringify(reasons)}`;

      if (disconnectStreak === 1 || disconnectStreak === 3) {
        msg +=
          `\nPage text: ${JSON.stringify(lines.slice(0, 25).map((l) => l.slice(0, 70)))}` +
          `\nBrowser console: ${JSON.stringify(afkConsole)}` +
          `\nBlocked by filter: ${JSON.stringify([...blockedSeen].slice(0, 12))}`;
      }

      if (disconnectStreak === 3) {
        msg +=
          '\nAnother service/account on the same network may hold the one live AFK slot.';
      }

      log(msg);

      await afkPage.goto(AFK_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 45000
      });

      afkLoadedAt = Date.now();

      await afkPage.waitForTimeout(7000);

      return;
    }

    if (disconnectStreak > 0) {
      log(
        `[AFK] ✅ Reconnected after ${disconnectStreak} disconnect(s) in a row`
      );

      disconnectStreak = 0;
      nextReloadAt = 0;
    }

    let earnedThisRound = 0;

    if (info.sessionEarned > lastSessionEarned) {
      earnedThisRound = +(
        info.sessionEarned - lastSessionEarned
      ).toFixed(2);
    }

    lastSessionEarned = info.sessionEarned;

    let status = '[AFK] Connected';

    if (info.activeUsers) status += ` | ${info.activeUsers} users`;
    if (info.multiplier) status += ` | x${info.multiplier}`;
    if (info.earningRate) status += ` | ${info.earningRate} c/min`;

    if (info.nextRewardSec !== null) {
      status += ` | Next: ${info.nextRewardSec}s`;
    }

    status += ` | Session: +${info.sessionEarned.toFixed(2)}`;

    if (earnedThisRound > 0) {
      status += ` | +${earnedThisRound}`;
    }

    const toDiscord =
      Date.now() - lastAfkDiscord >= AFK_DISCORD_INTERVAL_MS;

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

// ==================== KEEP ALIVE ====================

function keepAlive() {
  const target =
    process.env.KEEPALIVE_URL ||
    process.env.RENDER_EXTERNAL_URL;

  if (!target) return;

  const every =
    (parseFloat(process.env.KEEPALIVE_SEC || '600') || 600) * 1000;

  const ping = () => {
    try {
      const u = new URL(target);

      const req = (
        u.protocol === 'http:' ? http : https
      ).get(u, (res) => res.resume());

      req.on('error', () => {});
      req.setTimeout(10000, () => req.destroy());

    } catch (e) {}
  };

  setInterval(ping, every);

  log(
    `[START] Keep-awake ping → ${target} every ${Math.round(every / 60000)} min`,
    { discord: false }
  );
}

// ==================== MAIN ====================

async function main() {
  log(
    '[START] 🚀 Pingless AFK bot v20 online (AFK-only; Pingless handles server auto-renewal)'
  );

  log(
    `[START] Discord AFK logging: ${DISCORD_AFK_URL ? 'ON' : 'off'}`,
    { discord: false }
  );

  log(
    `[START] Config → session cookie: ${SID ? 'set' : 'MISSING'} | userId cookie: ${USER_ID ? 'set' : 'MISSING'}`
  );

  await initBrowser();

  if (!AFK_ENABLED) {
    log('[AFK] AFK is switched OFF on this service');
    return;
  }

  const ok = await startAFK();

  if (!ok) {
    log('[START] Login failed → retry in 5 min');
    setTimeout(main, 5 * 60 * 1000);
  }
}

if (require.main === module) {
  if (!SID) {
    console.error(
      'Missing PINGLESS_SID environment variable.'
    );
    process.exit(1);
  }

  server = http.createServer((q, s) => s.end('alive'));

  server.listen(PORT, () => {
    log(`[SERVER] listening on ${PORT}`);
  });

  keepAlive();

  setInterval(
    afkTick,
    (parseInt(process.env.AFK_TICK_SEC || '40', 10) || 40) * 1000
  );

  main();

  process.on('unhandledRejection', (e) => {
    log(`[START] ❌ Unhandled error: ${e && e.message ? e.message : e}`);
  });

  process.on('uncaughtException', (e) => {
    log(`[START] ❌ Uncaught exception: ${e && e.message ? e.message : e}`);
  });

  process.on('SIGTERM', async () => {
    log('[START] 🛑 SIGTERM received — shutting down');

    if (browser) {
      await browser.close().catch(() => {});
    }

    await afkQueue.flush().catch(() => {});

    server.close(() => process.exit(0));
  });
}

module.exports = {
  parseCredits,
  DiscordQueue,
  parseAFKPage,
  detectPresenceVerification
};
