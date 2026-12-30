/**
 * /api/stats — one player's own match log.
 *
 * Every match belongs to whoever entered it. Kirt's log of a match
 * against Trevor is Kirt's; if Trevor logs the same match it is a
 * separate record and neither of them sees the other's. Nothing here
 * publishes a number about somebody who didn't type it in themselves.
 *
 * Who you are is a name off the league list plus a four digit PIN —
 * no email, no reset mail, two taps to get back in on a new phone. A
 * forgotten PIN is an officer job (clear the player, they sign up
 * again); that is a text message in a league this size.
 *
 *   GET  /api/stats?who=<key>        X-Stat-Pin: 1234   everything
 *   POST { action:'signup', name, pin }
 *   POST { action:'signin', name, pin }
 *   POST { action:'save',   who, match }     upsert by match.id
 *   POST { action:'delete', who, id }
 *
 * Storage in the TOURNAMENTS KV the rest of the site uses:
 *   sp:<key>   the player  { key, name, pin (hashed), at }
 *   sm:<key>   their log   { matches: [...] }   newest first
 */

const MAX_MATCHES = 400;        // a long memory; a season is maybe 60
const MAX_RACKS = 60;
const MAX_TURNS = 120;          // per rack, far past anything real

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

const clean = (v, max) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
const keyOf = (name) => clean(name, 80).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const num = (v, lo, hi) => Math.max(lo, Math.min(hi, parseInt(v, 10) || 0));

/* The PIN is never stored. Four digits is weak on its own, so the hash
   is salted with the player's key — one stolen hash is no use against
   anybody else's. */
async function hash(key, pin) {
  const data = new TextEncoder().encode(`kpl-stats:${key}:${pin}`);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* Constant time compare, so a wrong PIN can't be found a character at
   a time by watching how long the answer takes. */
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

const okPin = (pin) => /^\d{4}$/.test(String(pin || ''));

async function player(kv, key) {
  return key ? await kv.get(`sp:${key}`, 'json') : null;
}

async function check(kv, key, pin) {
  const p = await player(kv, key);
  if (!p) return null;
  return same(p.pin, await hash(key, pin)) ? p : null;
}

async function log(kv, key) {
  return (await kv.get(`sm:${key}`, 'json')) || { matches: [] };
}

/* ── What a match is allowed to hold ──────────────────────────────
   Shapes are fixed here rather than trusted from the page, so a bad
   build or a poked request can't put junk in the log that the stats
   then have to defend against. */
/* 'lost' is pocketing the 8 and losing the rack with it. */
const ENDS = ['miss', 'safe', 'foul', 'scratch', 'won', 'lost'];
const KINDS = ['tournament', 'ladder', 'league', 'tricity', 'gambling', 'other'];

function cleanTurn(t) {
  return {
    who: t && t.who === 'opp' ? 'opp' : 'me',
    balls: num(t && t.balls, 0, 15),
    end: ENDS.includes(t && t.end) ? t.end : 'miss',
    brk: !!(t && t.brk),
    brkBalls: num(t && t.brkBalls, 0, 15),
    /* Jumps and kicks, split by whether the hit was legal. A bare jump or
       kick is an older row that carries no verdict. */
    jMake: num(t && t.jMake, 0, 10),   /* jumped and the ball dropped */
    jHit: num(t && t.jHit, 0, 10),     /* legal hit, nothing dropped */
    jFoul: num(t && t.jFoul, 0, 10),   /* missed it */
    kMake: num(t && t.kMake, 0, 10),
    kHit: num(t && t.kHit, 0, 10),
    kFoul: num(t && t.kFoul, 0, 10),
    jumpOk: num(t && t.jumpOk, 0, 10),
    jumpBad: num(t && t.jumpBad, 0, 10),
    kickOk: num(t && t.kickOk, 0, 10),
    kickBad: num(t && t.kickBad, 0, 10),
    jump: num(t && t.jump, 0, 10),
    kick: num(t && t.kick, 0, 10),
    noscratch: !!(t && t.noscratch),   /* lost the 8, cue ball stayed up */
    run: !!(t && t.run),               /* cleared the table in one visit */
    opball: num(t && t.opball, 0, 15),     /* theirs, pocketed by accident */
    at: num(t && t.at, 0, 9e15) || Date.now(),
  };
}

function cleanRack(r) {
  const turns = (Array.isArray(r && r.turns) ? r.turns : []).slice(0, MAX_TURNS).map(cleanTurn);
  return {
    breaker: r && r.breaker === 'opp' ? 'opp' : 'me',
    turns,
    winner: r && (r.winner === 'me' || r.winner === 'opp') ? r.winner : null,
  };
}

function cleanMatch(m) {
  if (!m || typeof m !== 'object') return null;
  const id = clean(m.id, 40).replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return null;
  return {
    id,
    at: num(m.at, 0, 9e15) || Date.now(),
    date: clean(m.date, 10),
    opp: clean(m.opp, 80),
    oppRating: num(m.oppRating, 0, 1000),
    event: clean(m.event, 80),
    where: clean(m.where, 60),
    kind: KINDS.includes(m.kind) ? m.kind : 'other',
    raceMe: num(m.raceMe, 1, 50) || 5,
    raceOpp: num(m.raceOpp, 1, 50) || 5,
    racks: (Array.isArray(m.racks) ? m.racks : []).slice(0, MAX_RACKS).map(cleanRack),
    done: !!m.done,
    note: clean(m.note, 200),
    saved: Date.now(),
  };
}

export async function onRequest({ request, env }) {
  const kv = env.TOURNAMENTS;
  if (!kv) return json({ ok: false, error: 'Storage is not set up on this site yet.' }, 501);

  const url = new URL(request.url);

  /* ── Read ── */
  if (request.method === 'GET') {
    const key = keyOf(url.searchParams.get('who'));
    const pin = request.headers.get('X-Stat-Pin') || '';
    const p = await check(kv, key, pin);
    if (!p) return json({ ok: false, error: 'That name and PIN do not match.', code: 'bad_pin' }, 403);
    const l = await log(kv, key);
    return json({ ok: true, player: { key: p.key, name: p.name }, matches: l.matches });
  }

  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
  }

  let body = {};
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Could not read that.' }, 400); }

  /* ── Getting in ── */
  if (body.action === 'signup' || body.action === 'signin') {
    const name = clean(body.name, 80);
    const key = keyOf(name);
    const pin = String(body.pin || '');
    if (!key) return json({ ok: false, error: 'Pick your name first.' }, 400);
    if (!okPin(pin)) return json({ ok: false, error: 'The PIN is four digits.' }, 400);

    const existing = await player(kv, key);

    if (body.action === 'signup') {
      if (existing) {
        return json({ ok: false, code: 'taken',
          error: `${existing.name} is already set up. Sign in with that PIN, or ask an officer if you've forgotten it.` }, 409);
      }
      const rec = { key, name, pin: await hash(key, pin), at: Date.now() };
      await kv.put(`sp:${key}`, JSON.stringify(rec));
      await kv.put(`sm:${key}`, JSON.stringify({ matches: [] }));
      return json({ ok: true, player: { key, name }, matches: [] });
    }

    if (!existing) return json({ ok: false, code: 'no_player', error: 'No one is set up under that name yet.' }, 404);
    const p = await check(kv, key, pin);
    if (!p) return json({ ok: false, code: 'bad_pin', error: 'That PIN is not right.' }, 403);
    const l = await log(kv, key);
    return json({ ok: true, player: { key: p.key, name: p.name }, matches: l.matches });
  }

  /* ── Everything else needs the PIN ── */
  const key = keyOf(body.who);
  const p = await check(kv, key, request.headers.get('X-Stat-Pin') || '');
  if (!p) return json({ ok: false, error: 'That name and PIN do not match.', code: 'bad_pin' }, 403);
  const l = await log(kv, key);

  if (body.action === 'save') {
    const m = cleanMatch(body.match);
    if (!m) return json({ ok: false, error: 'That match is missing an id.' }, 400);
    /* Same id overwrites, so the page can save as it goes without
       piling up a record per tap. */
    const i = l.matches.findIndex((x) => x.id === m.id);
    if (i >= 0) l.matches[i] = m; else l.matches.unshift(m);
    l.matches.sort((a, b) => (b.at || 0) - (a.at || 0));
    if (l.matches.length > MAX_MATCHES) l.matches.length = MAX_MATCHES;
    await kv.put(`sm:${key}`, JSON.stringify(l));
    return json({ ok: true, id: m.id, count: l.matches.length });
  }

  if (body.action === 'delete') {
    const id = clean(body.id, 40);
    const before = l.matches.length;
    l.matches = l.matches.filter((x) => x.id !== id);
    if (l.matches.length === before) return json({ ok: false, error: 'That match is gone already.' }, 404);
    await kv.put(`sm:${key}`, JSON.stringify(l));
    return json({ ok: true, count: l.matches.length });
  }

  if (body.action === 'wipe') {
    const n = l.matches.length;
    l.matches = [];
    await kv.put(`sm:${key}`, JSON.stringify(l));
    return json({ ok: true, cleared: n, count: 0 });
  }

  return json({ ok: false, error: 'Unknown action.' }, 400);
}
