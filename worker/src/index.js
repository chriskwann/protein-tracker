// Small go-between for the protein tracker and WHOOP.
// It holds the WHOOP client secret, which can't live in a public web page. It stores nothing:
// the WHOOP sign-in goes back to the phone as an encrypted text that only this server can open.
const WHOOP = 'https://api.prod.whoop.com';
const SCOPE = 'offline read:recovery read:cycles read:sleep read:workout';
const te = new TextEncoder(), td = new TextDecoder();
const b64 = u => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function key(env) {
  const base = await crypto.subtle.importKey('raw', te.encode(env.WHOOP_CLIENT_SECRET), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te.encode('protein-tracker'), info: te.encode('session-v1') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(env, o) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const c = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(env), te.encode(JSON.stringify(o))));
  return b64(iv) + '.' + b64(c);
}
async function unseal(env, s) {
  try {
    const [iv, c] = String(s).split('.').map(unb64);
    return JSON.parse(td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await key(env), c)));
  } catch { throw { code: 'reconnect' }; }
}

const api = env => env.WHOOP_API || WHOOP;          // WHOOP_API is only for local tests
async function token(env, body) {
  const r = await fetch(api(env) + '/oauth/oauth2/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.WHOOP_CLIENT_ID, client_secret: env.WHOOP_CLIENT_SECRET, ...body }),
  });
  if (r.status == 429 || r.status >= 500) throw { code: 'busy' };
  const j = await r.json().catch(() => ({}));
  if (j.error == 'invalid_client') throw { code: 'keys' };
  if (!r.ok || !j.access_token) throw { code: 'reconnect' };
  return { a: j.access_token, r: j.refresh_token || body.refresh_token, e: Date.now() + (j.expires_in || 3600) * 1000 };
}

// "2026-12-24" where the person was, moved on by some hours
function localDay(iso, off, plus = 0) {
  const m = /^([+-])(\d\d):?(\d\d)$/.exec(off || ''), min = m ? (m[1] == '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) : 0;
  const t = Date.parse(iso); return isNaN(t) ? null : new Date(t + min * 6e4 + plus * 36e5).toISOString().slice(0, 10);
}
const r1 = n => Math.round(n * 10) / 10, kcal = kj => Math.round(kj / 4.184);

export function summarise({ cycles, recovery, sleep, workouts }) {
  const days = {}, day = d => days[d] ??= {}, byCycle = {};
  const sleeps = Object.fromEntries((sleep || []).map(s => [s.id, s]));
  const main = {}; for (const s of sleep || []) if (!s.nap && s.cycle_id != null) main[s.cycle_id] = s;
  const rec = Object.fromEntries((recovery || []).map(r => [r.cycle_id, r]));
  // WHOOP's day starts when you fall asleep, so a cycle belongs to the day you woke up
  for (const c of [...(cycles || [])].sort((a, b) => a.start < b.start ? -1 : 1)) {
    const r = rec[c.id], s = sleeps[r?.sleep_id] || main[c.id];
    const d = s ? localDay(s.end, s.timezone_offset) : localDay(c.start, c.timezone_offset, 6);
    if (!d) continue; const o = day(d); byCycle[c.id] = d;
    if (c.score) { o.strain = r1(c.score.strain); o.kcal = kcal(c.score.kilojoule); }
    if (r?.score) { o.recovery = Math.round(r.score.recovery_score); o.rhr = Math.round(r.score.resting_heart_rate); o.hrv = Math.round(r.score.hrv_rmssd_milli); }
    const g = s?.score?.stage_summary;
    if (g) o.sleep = Math.round(((g.total_light_sleep_time_milli || 0) + (g.total_slow_wave_sleep_time_milli || 0) + (g.total_rem_sleep_time_milli || 0)) / 6e4);
  }
  for (const w of [...(workouts || [])].sort((a, b) => a.start < b.start ? -1 : 1)) {
    const d = localDay(w.start, w.timezone_offset); if (!d) continue;
    (day(d).workouts ??= []).push({ name: String(w.sport_name || 'Workout').slice(0, 40), min: Math.round((Date.parse(w.end) - Date.parse(w.start)) / 6e4) || 0,
      ...(w.score ? { strain: r1(w.score.strain), kcal: kcal(w.score.kilojoule) } : {}) });
  }
  return days;
}

async function data(env, session) {
  let t = await unseal(env, session), fresh = null;
  const renew = async () => { t = await token(env, { grant_type: 'refresh_token', refresh_token: t.r, scope: 'offline' }); fresh = await seal(env, t); };
  if (t.e < Date.now() + 6e4) await renew();
  const get = async p => {
    const r = await fetch(`${api(env)}/developer/v2/${p}?limit=25`, { headers: { authorization: 'Bearer ' + t.a } });
    return r.ok ? (await r.json()).records || [] : { status: r.status };
  };
  const all = () => Promise.all(['cycle', 'recovery', 'activity/sleep', 'activity/workout'].map(get));
  let L = await all();
  if (!fresh && L.some(x => x.status == 401)) { await renew(); L = await all(); }
  // the renewed sign-in must reach the phone even if the data didn't: the old one no longer works
  const bad = L.find(x => x.status), ok = L.map(x => Array.isArray(x) ? x : null);
  if (ok.every(x => !x)) return { session: fresh, error: bad.status == 401 ? 'reconnect' : bad.status == 429 ? 'busy' : 'down' };
  return { session: fresh, days: summarise({ cycles: ok[0], recovery: ok[1], sleep: ok[2], workouts: ok[3] }) };
}

export default {
  async fetch(req, env) {
    const app = new URL(env.APP_URL), path = new URL(req.url).pathname;
    const head = { 'access-control-allow-origin': app.origin, 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST', 'access-control-max-age': '86400', vary: 'origin', 'cache-control': 'no-store' };
    const send = (o, status = 200) => Response.json(o, { status, headers: head });
    if (req.method == 'OPTIONS') return new Response(null, { status: 204, headers: head });
    if (req.method == 'GET' && path == '/') return new Response(env.WHOOP_CLIENT_ID && env.WHOOP_CLIENT_SECRET ? 'Ready. Paste this address into the protein tracker.' : 'Running, but the WHOOP client ID and secret are missing.', { headers: { 'content-type': 'text/plain' } });
    if (req.method != 'POST' || req.headers.get('origin') != app.origin) return send({ error: 'not_allowed' }, 403);
    try {
      if (!env.WHOOP_CLIENT_ID || !env.WHOOP_CLIENT_SECRET) throw { code: 'keys' };
      const b = await req.json().catch(() => ({}));
      if (path == '/start') {
        if (!/^[\w-]{8,64}$/.test(b.state || '')) throw { code: 'bad' };
        return send({ url: `${WHOOP}/oauth/oauth2/auth?` + new URLSearchParams({ client_id: env.WHOOP_CLIENT_ID, redirect_uri: env.APP_URL, response_type: 'code', scope: SCOPE, state: b.state }) });
      }
      if (path == '/connect') return send({ session: await seal(env, await token(env, { grant_type: 'authorization_code', code: String(b.code || ''), redirect_uri: env.APP_URL })) });
      if (path == '/data') return send(await data(env, b.session));
      if (path == '/disconnect') {
        let t = await unseal(env, b.session);
        if (t.e < Date.now() + 6e4) t = await token(env, { grant_type: 'refresh_token', refresh_token: t.r, scope: 'offline' });
        const r = await fetch(api(env) + '/developer/v2/user/access', { method: 'DELETE', headers: { authorization: 'Bearer ' + t.a } });
        return send({ revoked: r.ok });
      }
      return send({ error: 'bad' }, 404);
    } catch (e) { return send({ error: e?.code || 'down' }, e?.code ? 400 : 502); }
  },
};
