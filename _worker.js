// Cloudflare Pages — Advanced mode (_worker.js en la RAÍZ).
// 1) Protege todo el sitio con una pantalla de login propia (perfil Payco Intelligence).
// 2) Expone /api/quotes: cotizaciones de mercado en vivo (solo para sesiones autenticadas).
// Variables de entorno: CFP_USERNAME (opcional, default "payco") y CFP_PASSWORD (obligatoria).
const COOKIE = 'payco_intelligence';
const TTL = 43200; // 12 h
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const QUOTES_TTL = 600; // 10 min de caché para las cotizaciones

async function token(pass) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('payco-intelligence-session-v1'));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ---------------- Cotizaciones ---------------- */
const BU_PER_TON = 36.7437;   // soja: bushels por tonelada métrica
const CWT_PER_TON = 22.0462;  // arroz CBOT: quintales (cwt) por tonelada métrica
const BU_PER_TON_CORN = 39.3683; // maíz: 56 lb/bushel -> bushels por tonelada
const BU_PER_TON_WHEAT = 36.7437; // trigo: 60 lb/bushel -> bushels por tonelada
const SC_PER_TON = 20;        // arroz: sacas de 50 kg por tonelada

function ptNum(s) { // "1.234,56" -> 1234.56
  if (s == null) return null;
  const v = parseFloat(String(s).trim().replace(/\./g, '').replace(',', '.'));
  return isFinite(v) ? v : null;
}

async function yahoo(sym) {
  const r = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym) + '?interval=1d&range=5d',
    { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
  if (!r.ok) throw new Error('yahoo ' + sym + ' ' + r.status);
  const j = await r.json();
  const m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
  if (!m || typeof m.regularMarketPrice !== 'number') throw new Error('yahoo ' + sym + ' sin precio');
  const p = m.regularMarketPrice, prev = (typeof m.chartPreviousClose === 'number') ? m.chartPreviousClose : null;
  return { p: p, prev: prev, chg: (prev ? p / prev - 1 : null), t: m.regularMarketTime || null };
}

async function cepeaRice() {
  // Página pública del indicador (trae valor en R$, variación diaria y valor en US$ por saca de 50 kg)
  const r = await fetch('https://cepea.org.br/br/indicador/arroz.aspx',
    { headers: { 'User-Agent': UA, 'Accept-Language': 'pt-BR,pt;q=0.9' } });
  if (!r.ok) throw new Error('cepea ' + r.status);
  const html = await r.text();
  const m = html.match(/<td>\s*(\d{2}\/\d{2}\/\d{4})\s*<\/td>\s*<td>\s*([\d.,]+)\s*<\/td>\s*<td>\s*(-?[\d.,]+)\s*%\s*<\/td>\s*<td>\s*(-?[\d.,]+)\s*%\s*<\/td>\s*<td>\s*([\d.,]+)\s*<\/td>/);
  if (!m) throw new Error('cepea sin fila');
  const usdSc = ptNum(m[5]), brlSc = ptNum(m[2]), varDia = ptNum(m[3]), varMes = ptNum(m[4]);
  if (usdSc == null) throw new Error('cepea sin USD');
  return {
    p: usdSc * SC_PER_TON,          // USD por tonelada
    chg: varDia != null ? varDia / 100 : null,
    chgMes: varMes != null ? varMes / 100 : null,
    brl: brlSc != null ? brlSc * SC_PER_TON : null,
    date: m[1]
  };
}

async function sofr90() {
  const r = await fetch('https://markets.newyorkfed.org/api/rates/secured/sofrai/last/3.json', { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('nyfed ' + r.status);
  const j = await r.json();
  const a = j && j.refRates;
  if (!a || !a.length) throw new Error('nyfed vacío');
  const cur = a[0].average90day, prev = a.length > 1 ? a[1].average90day : null;
  return { p: cur, prevRate: prev, bp: (prev != null ? (cur - prev) * 100 : null), date: a[0].effectiveDate };
}

async function buildQuotes() {
  const tasks = [
    yahoo('BRL=X'),      // 0  USD/BRL
    cepeaRice(),         // 1  arroz CEPEA (spot Brasil, USD/ton)
    yahoo('ZS=F'),       // 2  soja CBOT (centavos/bushel)
    yahoo('EURUSD=X'),   // 3  EUR/USD
    sofr90(),            // 4  SOFR promedio 90 días
    yahoo('PYG=X'),      // 5  USD/PYG
    yahoo('ZR=F'),       // 6  arroz cáscara CBOT (USD/cwt)
    yahoo('HO=F'),       // 7  diésel ULSD NY (USD/galón)
    yahoo('NG=F'),       // 8  gas natural (USD/MMBtu) — proxy de urea
    yahoo('DX-Y.NYB'),   // 9  índice dólar DXY
    yahoo('CNY=X'),      // 10 USD/CNY
    yahoo('ZC=F'),       // 11 maíz CBOT (centavos/bushel)
    yahoo('ZW=F')        // 12 trigo CBOT (centavos/bushel)
  ];
  const s = await Promise.allSettled(tasks);
  const ok = i => s[i].status === 'fulfilled' ? s[i].value : null;
  const err = i => s[i].status === 'rejected' ? String(s[i].reason).slice(0, 90) : null;

  const brl = ok(0), rice = ok(1), soy = ok(2), eur = ok(3), sofr = ok(4), pyg = ok(5),
        zr = ok(6), ho = ok(7), ng = ok(8), dxy = ok(9), cny = ok(10), zc = ok(11), zw = ok(12);
  const items = {};
  items.usdbrl   = brl  ? { v: brl.p, chg: brl.chg } : { err: err(0) };
  items.eurusd   = eur  ? { v: eur.p, chg: eur.chg } : { err: err(3) };
  items.usdpyg   = pyg  ? { v: pyg.p, chg: pyg.chg } : { err: err(5) };
  items.sofr     = sofr ? { v: sofr.p, bp: sofr.bp, date: sofr.date } : { err: err(4) };
  items.rice     = rice ? { v: rice.p, chg: rice.chg, chgMes: rice.chgMes, date: rice.date } : { err: err(1) };
  items.riceCbot = zr   ? { v: zr.p * CWT_PER_TON, chg: zr.chg } : { err: err(6) };
  items.soy      = soy  ? { v: soy.p / 100 * BU_PER_TON, chg: soy.chg } : { err: err(2) };
  items.corn     = zc   ? { v: zc.p / 100 * BU_PER_TON_CORN, chg: zc.chg } : { err: err(11) };
  items.wheat    = zw   ? { v: zw.p / 100 * BU_PER_TON_WHEAT, chg: zw.chg } : { err: err(12) };
  items.diesel   = ho   ? { v: ho.p, chg: ho.chg } : { err: err(7) };
  items.gas      = ng   ? { v: ng.p, chg: ng.chg } : { err: err(8) };
  items.dxy      = dxy  ? { v: dxy.p, chg: dxy.chg } : { err: err(9) };
  items.usdcny   = cny  ? { v: cny.p, chg: cny.chg } : { err: err(10) };
  return { ts: new Date().toISOString(), items: items };
}

async function quotesResponse() {
  const cache = caches.default;
  const ck = new Request('https://payco.intelligence/__quotes_v3');
  const hit = await cache.match(ck);
  if (hit) return hit;
  let body;
  try { body = await buildQuotes(); }
  catch (e) { body = { ts: new Date().toISOString(), items: {}, error: String(e).slice(0, 120) }; }
  const res = new Response(JSON.stringify(body), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=' + QUOTES_TTL
    }
  });
  try { await cache.put(ck, res.clone()); } catch (e) { /* noop */ }
  return res;
}

/* ---------------- Login ---------------- */
function loginPage(error) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Payco Intelligence — Acceso</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Libre+Franklin:wght@400;600;700&family=News+Cycle:wght@400;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Segoe UI',Arial,Helvetica,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;color:#1B2A3A;
 background:linear-gradient(180deg,#FBFCFD 0%,#EAF1F7 100%)}
.card{width:100%;max-width:392px;background:#FFFFFF;border:1px solid #E5E9EE;border-radius:2px;padding:46px 40px 30px;box-shadow:0 18px 50px rgba(31,78,120,.10)}
.overline{display:none}
.loginto{font-family:'News Cycle',Arial,sans-serif;font-size:15px;font-weight:400;text-align:center;color:#6B7785;letter-spacing:.3px}
.brandlogo{font-family:'Libre Franklin',Arial,sans-serif;font-size:23px;font-weight:700;text-align:center;letter-spacing:1.5px;text-transform:uppercase;color:#1B2A3A;margin-top:5px;line-height:1.18}
.brandlogo span{color:#1F4E78}
.tagline{display:none}
.rule{width:46px;height:2px;background:#1F4E78;opacity:.85;margin:18px auto 28px}
label{display:block;font-size:11px;letter-spacing:.6px;color:#6B7785;text-transform:uppercase;margin:0 0 6px}
input{width:100%;background:#F7F9FB;border:1px solid #DCE2E8;border-radius:2px;padding:12px 13px;color:#1B2A3A;font-size:14px;margin-bottom:16px;outline:none;transition:border-color .15s,box-shadow .15s,background .15s}
input:focus{border-color:#1F4E78;background:#fff;box-shadow:0 0 0 3px rgba(31,78,120,.12)}
button{width:100%;margin-top:6px;padding:13px;border:none;border-radius:2px;cursor:pointer;font-family:'News Cycle',Arial,sans-serif;font-size:13.5px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:#fff;background:#1F4E78;transition:background .15s}
button:hover{background:#1A4368}
.err{background:#FCEBEB;border:1px solid #E7B7B5;color:#A32D2D;font-size:12.5px;padding:9px 11px;border-radius:2px;margin-bottom:14px;text-align:center}
.foot{text-align:center;font-size:11px;color:#8B97A4;margin-top:24px;letter-spacing:.5px}
</style></head>
<body>
<div class="card">
  <div class="loginto">Log in to</div>
  <div class="brandlogo">Payco <span>Intelligence</span></div>
  <div class="rule"></div>
  <form method="POST" action="/">
    <label for="user">Usuario</label>
    <input id="user" type="text" name="user" autocomplete="username" autofocus required>
    <label for="pass">Contraseña</label>
    <input id="pass" type="password" name="pass" autocomplete="current-password" required>
    ${error ? '<div class="err">Usuario o contraseña incorrectos.</div>' : ''}
    <button type="submit">Ingresar</button>
  </form>
  <div class="foot">Acceso restringido · uso interno</div>
</div>
</body></html>`;
}

export default {
  async fetch(request, env) {
    const USER = env.CFP_USERNAME || 'payco';
    const PASS = env.CFP_PASSWORD;
    if (!PASS) return new Response('Falta configurar CFP_PASSWORD en Cloudflare Pages.', { status: 503 });

    const url = new URL(request.url);
    const good = await token(PASS);
    const secure = 'Path=/; Max-Age=' + TTL + '; HttpOnly; Secure; SameSite=Strict';

    if (url.pathname === '/logout') {
      return new Response(null, { status: 302, headers: { 'Location': '/', 'Set-Cookie': COOKIE + '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict' } });
    }

    if (request.method === 'POST' && url.pathname !== '/api/quotes') {
      const form = await request.formData();
      const u = (form.get('user') || '').toString();
      const p = (form.get('pass') || '').toString();
      if (u === USER && p === PASS) {
        return new Response(null, { status: 302, headers: { 'Location': '/', 'Set-Cookie': COOKIE + '=' + good + '; ' + secure } });
      }
      return new Response(loginPage(true), { status: 401, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    const cookie = request.headers.get('Cookie') || '';
    const m = cookie.match(/(?:^|;\s*)payco_intelligence=([a-f0-9]+)/);
    const authed = !!(m && m[1] === good);

    // API de cotizaciones: solo con sesión válida
    if (url.pathname === '/api/quotes') {
      if (!authed) return new Response(JSON.stringify({ error: 'no autorizado' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      return quotesResponse();
    }

    if (authed) return env.ASSETS.fetch(request); // sesión válida -> sirve el sitio estático

    return new Response(loginPage(false), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
};
