/* ── Three Dads and a Mitch — Tri City match tracker ───────────────
   Keeps one match in progress plus every match already played, so a
   phone in the bar and a phone on the couch see the same thing.

   One password covers watching and scoring: everybody who has it can
   read, and the same people enter the games. That's deliberate — it's
   a team page, not a league system.

   Scoring, as the team plays it:
     · 12 games, 3 rounds of 4.
     · The winner of a game is down for 10 balls however they won it.
       The loser is down for whatever they actually had, 0 to 9.
     · TR or ERO rides along beside the score as a note.
     · The weaker team is spotted balls every round — 1 per 100 Fargo
       between the two team totals, capped at 4 a round.
     · The match goes to the higher ball total, handicap in.

   threedads v1.00
   ──────────────────────────────────────────────────────────────── */

const DOC      = 'threedads:v1';
const ROUNDS   = 3;
const PER_ROUND = 4;          /* games in a round */
const WIN_BALLS = 10;         /* a win is 10 balls, however it came */
const MAX_BALLS = 9;          /* the most a loser can have */
const PER_BALL  = 100;        /* Fargo per ball of spot */
const ROUND_TO  = 100;        /* team totals round to this */
const CAP_ROUND = 4;          /* most spot balls in one round */
const COUNT_TOP = 4;          /* a team plays at its top four */
const UNDO_DEPTH = 15;
const KEEP_HISTORY = 40;

const store = env => env.TOURNAMENTS || env.LEAGUE || env.KV || env.SIGNUPS || null;
const pass  = env => env.THREEDADS_PW || 'mitch';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-League-Pass',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  },
});

const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 60);
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });

function blank() {
  return { v: 1, live: null, history: [], updatedAt: null, undo: [] };
}

async function read(env) {
  const kv = store(env);
  if (!kv) throw new Error('No KV binding on this Function.');
  const raw = await kv.get(DOC);
  if (!raw) return blank();
  try { return Object.assign(blank(), JSON.parse(raw)); }
  catch (e) { return blank(); }
}

async function write(env, doc, before) {
  doc.updatedAt = new Date().toISOString();
  if (before) {
    const { undo, ...snap } = before;
    doc.undo = [snap, ...(doc.undo || [])].slice(0, UNDO_DEPTH);
  }
  await store(env).put(DOC, JSON.stringify(doc));
}

/* ── the spot ──────────────────────────────────────────────────────
   A team plays at its top four ratings added up and rounded to the
   nearest hundred. The gap between the two, over a hundred, is the
   balls the weaker side gets each round. */
const roundTo = n => Math.round((Number(n) || 0) / ROUND_TO) * ROUND_TO;

function teamTotal(players) {
  return (players || [])
    .map(p => Number(p && p.rating) || 0)
    .sort((a, b) => b - a)
    .slice(0, COUNT_TOP)
    .reduce((a, b) => a + b, 0);
}

function spotFor(ourPlayers, oppPlayers) {
  const ours = roundTo(teamTotal(ourPlayers));
  const theirs = roundTo(teamTotal(oppPlayers));
  const perRound = Math.min(CAP_ROUND, Math.floor(Math.abs(ours - theirs) / PER_BALL));
  return {
    ourRating: ours,
    oppRating: theirs,
    perRound,
    perMatch: perRound * ROUNDS,
    /* Level ratings mean nobody is spotted anything. */
    to: perRound === 0 ? null : (ours < theirs ? 'us' : 'them'),
  };
}

/* ── working out where a match stands ─────────────────────────────
   Done here rather than in the page so the scoreboard on a watcher's
   phone can't drift from the one doing the scoring. */
function tally(m) {
  if (!m) return null;
  const rounds = [];
  for (let r = 1; r <= ROUNDS; r++) {
    const games = (m.games || []).filter(g => g.round === r)
      .sort((a, b) => a.slot - b.slot);
    const played = games.filter(g => g.winner);
    let us = 0, them = 0;
    played.forEach(g => {
      const lose = Math.max(0, Math.min(MAX_BALLS, Number(g.loserBalls) || 0));
      if (g.winner === 'us') { us += WIN_BALLS; them += lose; }
      else { them += WIN_BALLS; us += lose; }
    });
    /* The spot lands once the round is finished — part of a round
       with the full spot already on would read as a lead nobody has. */
    const done = played.length === PER_ROUND;
    const spotUs   = done && m.spotTo === 'us'   ? m.spotPerRound : 0;
    const spotThem = done && m.spotTo === 'them' ? m.spotPerRound : 0;
    rounds.push({
      round: r, played: played.length, done,
      rawUs: us, rawThem: them,
      spotUs, spotThem,
      us: us + spotUs, them: them + spotThem,
      won: !done ? null : (us + spotUs) > (them + spotThem) ? 'us'
         : (them + spotThem) > (us + spotUs) ? 'them' : 'tie',
    });
  }
  const us   = rounds.reduce((a, r) => a + r.us, 0);
  const them = rounds.reduce((a, r) => a + r.them, 0);
  const played = rounds.reduce((a, r) => a + r.played, 0);
  return {
    rounds, us, them, played,
    complete: played === ROUNDS * PER_ROUND,
    leader: us > them ? 'us' : them > us ? 'them' : 'tie',
  };
}

const view = doc => ({
  live: doc.live ? { ...doc.live, tally: tally(doc.live) } : null,
  history: (doc.history || []).map(m => ({ ...m, tally: tally(m) })),
  updatedAt: doc.updatedAt,
  undoDepth: (doc.undo || []).length,
  rules: { rounds: ROUNDS, perRound: PER_ROUND, winBalls: WIN_BALLS, maxBalls: MAX_BALLS, capRound: CAP_ROUND },
});

const okPass = (request, env) =>
  (request.headers.get('X-League-Pass') || '') === pass(env);

export async function onRequestOptions() { return json({ ok: true }); }

export async function onRequestGet({ request, env }) {
  if (!okPass(request, env)) return json({ ok: false, error: 'Wrong password.' }, 401);
  try {
    const doc = await read(env);
    return json({ ok: true, ...view(doc) });
  } catch (e) { return json({ ok: false, error: e.message }, 500); }
}

export async function onRequestPost({ request, env }) {
  if (!okPass(request, env)) return json({ ok: false, error: 'Wrong password.' }, 401);

  let body;
  try { body = await request.json(); }
  catch (e) { return json({ ok: false, error: 'Bad request.' }, 400); }

  let doc;
  try { doc = await read(env); }
  catch (e) { return json({ ok: false, error: e.message }, 500); }

  const before = JSON.parse(JSON.stringify(doc));
  const action = String(body.action || '');
  let said = '';

  switch (action) {
    case 'ping':
      return json({ ok: true, said: '', ...view(doc) });

    /* Open a new match. The ratings come from the page, which reads
       them off the Tri City signups, so the spot is settled once here
       and doesn't move if somebody's rating changes mid-match. */
    case 'start': {
      if (doc.live && !body.force) {
        return json({ ok: false, error: 'There’s a match on already. Commit it or throw it away first.' }, 409);
      }
      const opponent = clean(body.opponent);
      if (!opponent) return json({ ok: false, error: 'Which team are we playing?' }, 400);
      const spot = spotFor(body.ourPlayers || [], body.oppPlayers || []);
      doc.live = {
        id: 'm' + Date.now().toString(36),
        opponent, oppId: clean(body.oppId),
        event: clean(body.event) || 'kemmerer',
        home: !!body.home,
        date: String(body.date || today()).slice(0, 10),
        started: new Date().toISOString(),
        ourRating: spot.ourRating, oppRating: spot.oppRating,
        spotPerRound: spot.perRound, spotPerMatch: spot.perMatch, spotTo: spot.to,
        ourPlayers: (body.ourPlayers || []).map(p => ({ name: clean(p.name), rating: Number(p.rating) || 0 })),
        oppPlayers: (body.oppPlayers || []).map(p => ({ name: clean(p.name), rating: Number(p.rating) || 0 })),
        games: [],
      };
      said = `Match started against ${opponent}.`;
      break;
    }

    /* One game in or changed. Sent whole rather than patched, so a
       correction looks the same as a first entry. */
    case 'game': {
      if (!doc.live) return json({ ok: false, error: 'No match on.' }, 400);
      const round = Number(body.round), slot = Number(body.slot);
      if (!(round >= 1 && round <= ROUNDS) || !(slot >= 1 && slot <= PER_ROUND)) {
        return json({ ok: false, error: 'That game isn’t on the sheet.' }, 400);
      }
      const winner = body.winner === 'us' || body.winner === 'them' ? body.winner : null;
      if (!winner) return json({ ok: false, error: 'Who won it?' }, 400);
      const us = clean(body.us), them = clean(body.them);
      if (!us || !them) return json({ ok: false, error: 'Both players are needed.' }, 400);
      const flag = ['TR', 'ERO'].includes(String(body.flag || '').toUpperCase())
        ? String(body.flag).toUpperCase() : null;

      const rec = {
        round, slot, us, them, winner,
        loserBalls: Math.max(0, Math.min(MAX_BALLS, parseInt(body.loserBalls, 10) || 0)),
        flag,
        at: new Date().toISOString(),
      };
      const at = doc.live.games.findIndex(g => g.round === round && g.slot === slot);
      if (at >= 0) doc.live.games[at] = rec; else doc.live.games.push(rec);
      doc.live.games.sort((a, b) => a.round - b.round || a.slot - b.slot);

      const w = winner === 'us' ? us : them;
      said = `Round ${round}, game ${slot}: ${w} ${WIN_BALLS}–${rec.loserBalls}`
           + (flag ? ` (${flag})` : '') + '.';
      break;
    }

    case 'clear': {
      if (!doc.live) return json({ ok: false, error: 'No match on.' }, 400);
      const n = doc.live.games.length;
      doc.live.games = doc.live.games.filter(
        g => !(g.round === Number(body.round) && g.slot === Number(body.slot)));
      if (doc.live.games.length === n) return json({ ok: false, error: 'Nothing there to clear.' }, 404);
      said = `Round ${body.round}, game ${body.slot} cleared.`;
      break;
    }

    /* Put the match in the book. It goes to the higher ball total. */
    case 'commit': {
      if (!doc.live) return json({ ok: false, error: 'No match on.' }, 400);
      const t = tally(doc.live);
      if (!t.complete && !body.force) {
        return json({ ok: false, error: `Only ${t.played} of ${ROUNDS * PER_ROUND} games are in.` }, 400);
      }
      const done = {
        ...doc.live,
        finishedAt: new Date().toISOString(),
        finalUs: t.us, finalThem: t.them,
        result: t.leader,
        partial: !t.complete,
      };
      doc.history = [done, ...(doc.history || [])].slice(0, KEEP_HISTORY);
      doc.live = null;
      said = t.leader === 'us' ? `Won it ${t.us}–${t.them}.`
           : t.leader === 'them' ? `Lost ${t.us}–${t.them}.`
           : `Tied ${t.us}–${t.them}.`;
      break;
    }

    case 'discard': {
      if (!doc.live) return json({ ok: false, error: 'No match on.' }, 400);
      said = `Match against ${doc.live.opponent} thrown away.`;
      doc.live = null;
      break;
    }

    case 'remove': {
      const id = String(body.id || '');
      const at = (doc.history || []).findIndex(m => m.id === id);
      if (at < 0) return json({ ok: false, error: 'That match isn’t in the book.' }, 404);
      said = `${doc.history[at].opponent} removed from the history.`;
      doc.history.splice(at, 1);
      break;
    }

    case 'undo': {
      const stack = doc.undo || [];
      if (!stack.length) return json({ ok: false, error: 'Nothing to undo.' }, 400);
      const prev = Object.assign(blank(), stack[0]);
      prev.undo = stack.slice(1);
      await write(env, prev, null);
      return json({ ok: true, said: 'Last change undone.', ...view(prev) });
    }

    default:
      return json({ ok: false, error: `Don’t know how to "${action}".` }, 400);
  }

  try { await write(env, doc, before); }
  catch (e) { return json({ ok: false, error: e.message }, 500); }
  return json({ ok: true, said, ...view(doc) });
}
