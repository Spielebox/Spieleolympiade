// Reine Raum-Logik ohne Cloudflare-Abhängigkeit (testbar mit Node).
export const TIE_MS = -1;          // keine Gleichzeitigkeit: laut ermittelter Zeit gibt es immer genau einen Ersten
export const MAX_AGE_MS = 3000;    // älteste erlaubte Rückdatierung eines Buzzers
export const HAND_MAX = 14000;     // größte erlaubte Handschrift-Antwort (Zeichen der Bild-URL)

export const DROP_MAX = 5000000;   // größter Einwurf (Zeichen, ca. 5 MB)
export const CHUNK_MAX = 120000;   // größtes Teilstück pro Nachricht

export function newState(hostKey, now, kind) {
  return { hostKey, created: now, kind: kind === 'oly' ? 'oly' : 'quiz', drops: {}, leader: null, game: null, prep: null, roster: [], claims: {}, guestNo: 0,
    round: { no: 0, open: false, openedAt: 0, buzzes: [], wrong: [] } };
}

const clean = (s, n = 40) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);

export function setRoster(st, list) {
  const guests = st.roster.filter(r => r.guest);
  st.roster = (Array.isArray(list) ? list : []).slice(0, 60).filter(r => r && typeof r === 'object').map(r => ({
    id: clean(r.id, 24), name: clean(r.name), emoji: clean(r.emoji, 8), color: clean(r.color, 12),
  })).filter(r => r.id && r.name);
  guests.forEach(g => { if (!st.roster.some(r => r.id === g.id)) st.roster.push(g); });
  Object.keys(st.claims).forEach(id => { if (!st.roster.some(r => r.id === id)) delete st.claims[id]; });
  return true;
}

export function claim(st, dev, rid, alive) {
  const r = st.roster.find(x => x.id === rid);
  if (!r) return 'unknown';
  if (st.claims[rid] && st.claims[rid] !== dev && (!alive || alive(st.claims[rid]))) return 'taken';
  release(st, dev);
  st.claims[rid] = dev;
  return 'ok';
}
export function release(st, dev) { Object.keys(st.claims).forEach(id => { if (st.claims[id] === dev) delete st.claims[id]; }); }
export const ridOf = (st, dev) => Object.keys(st.claims).find(id => st.claims[id] === dev) || null;

export function addGuest(st, dev, name) {
  name = clean(name, 24); if (!name) return 'empty';
  if (st.roster.some(r => r.name.toLowerCase() === name.toLowerCase())) return 'exists';
  const id = 'g' + (++st.guestNo);
  st.roster.push({ id, name, emoji: '', color: '', guest: true });
  release(st, dev); st.claims[id] = dev;
  return 'ok';
}

export function openRound(st, now) { st.round = { no: st.round.no + 1, open: true, openedAt: now, buzzes: [], wrong: [] }; }
export function closeRound(st) { st.round.open = false; }
export function reopen(st) { st.round.open = true; }

export function buzz(st, rid, ts, now, rtt) {
  const R = st.round;
  if (st.leader && rid === st.leader) return false;
  if (!R.open || !st.roster.some(r => r.id === rid) || R.buzzes.some(b => b.id === rid)) return false;
  let t = Number(ts); if (!isFinite(t)) t = now;
  t = Math.min(now, Math.max(now - MAX_AGE_MS, t));
  R.buzzes.push({ id: rid, t, rtt: isFinite(rtt) ? Math.round(rtt) : null });
  R.buzzes.sort((a, b) => a.t - b.t);
  return true;
}

// Gruppen gleichzeitiger Buzzer: [{ids, t0, start}] (start = Index des ersten, rank = start+1)
export function groups(st) {
  const out = [];
  st.round.buzzes.forEach((b, i) => {
    const g = out[out.length - 1];
    if (g && b.t - g.t0 <= TIE_MS) g.ids.push(b.id); else out.push({ ids: [b.id], t0: b.t, start: i });
  });
  return out;
}
export function answering(st) {
  const wrong = new Set(st.round.wrong);
  for (const g of groups(st)) { const ids = g.ids.filter(i => !wrong.has(i)); if (ids.length) return ids; }
  return [];
}
export function markWrong(st, ids) { (Array.isArray(ids) ? ids : []).forEach(i => { if (!st.round.wrong.includes(i)) st.round.wrong.push(i); }); }
export function wrongNext(st) { markWrong(st, answering(st)); }
export function resetBuzz(st) { st.round.buzzes = []; st.round.wrong = []; }

/* ---- Fragen mit Antworten am Handy ---- */
export function niceStep(span) {
  const raw = span / 200, mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * mag;
}
export function askQuestion(st, q, now) { st.qres = null; st.qresp = null; st.qsol = '';
  if (!q || typeof q !== 'object') return false;
  const input = ['tap', 'type', 'hand', 'dial', 'sort', 'bluff', 'poker'].includes(q.input) ? q.input : null; if (!input) return false;
  const o = { no: 0, input, text: clean(q.text, 400), emoji: clean(q.emoji, 80), cat: clean(q.cat, 20), hint: clean(q.hint, 120), open: true, at: now, answers: {}, fast: !!q.fast && input !== 'dial' };
  if (['tap', 'type', 'hand'].includes(input) && ['all', 'first'].includes(q.zock)) { o.zock = q.zock; o.zocks = {}; o.fast = false; o.ztip = ['k', 'n'].includes(q.ztip) ? q.ztip : 'any'; }
  if (input === 'tap') {
    o.options = (Array.isArray(q.options) ? q.options : []).slice(0, 6).map(x => clean(x, 80));
    if (o.options.filter(x => x).length < 2) return false;
  }
  if (input === 'poker') { const mx = Math.floor(Number(q.pmax)); o.pk = { phase: 'bid', max: mx > 0 && mx <= 99 ? mx : 99, bids: {}, order: [], cur: 0, n: 0, out: [], pts: {}, hist: [] }; o.fast = false; }
  if (input === 'bluff') { o.bl = { phase: 'write', fields: [], picks: {} }; o.fast = false; }
  if (input === 'sort') {
    o.items = (Array.isArray(q.items) ? q.items : []).slice(0, 8).map(x => clean(x, 80)).filter(x => x);
    if (o.items.length < 3) return false;
  }
  if (input === 'dial') {
    const a = Number(q.est && q.est.min), b = Number(q.est && q.est.max);
    if (!(isFinite(a) && isFinite(b) && a < b)) return false;
    o.est = { min: a, max: b, unit: clean(q.est.unit, 12), step: niceStep(b - a) };
  }
  o.no = st.qno = (st.qno || 0) + 1; st.q = o; return true;
}
// Zocken: bet === null: nicht zocken; 'start': ich zocke (sofort, ohne Bestätigung); { k: [ids die es sicher wissen], n: [ids die es sicher nicht wissen] }: Tipps (jederzeit änderbar, solange offen)
export function zockTipsOpen(st) {
  const Q = st.q; if (!Q || !Q.zock) return false; if (!Q.open) return true;
  const ids = st.roster.filter(r => st.claims[r.id] && !(st.leader && r.id === st.leader)).map(r => r.id);
  return ids.length > 0 && ids.every(i => Q.answers[i]);
}
export function submitZock(st, rid, bet) {
  const Q = st.q; if (!Q || !Q.zock) return 'closed';
  if (!st.roster.some(r => r.id === rid) || (st.leader && rid === st.leader)) return 'bad';
  if (!Q.answers[rid]) return 'noans';
  const cur = Q.zocks[rid];
  if (bet && typeof bet === 'object') {
    if (!cur || cur.pass) return 'bad';
    if (!zockTipsOpen(st)) return 'early';
    const okId = i => typeof i === 'string' && i !== rid && st.roster.some(r => r.id === i) && !(st.leader && i === st.leader);
    const k = [...new Set(Array.isArray(bet.k) ? bet.k : [])], n = [...new Set(Array.isArray(bet.n) ? bet.n : [])];
    if (!k.every(okId) || !n.every(okId) || k.some(i => n.includes(i))) return 'bad';
    if ((Q.ztip === 'k' && (n.length || k.length > 1)) || (Q.ztip === 'n' && (k.length || n.length > 1))) return 'bad';
    cur.k = k; cur.n = n; return 'ok';
  }
  if (!Q.open) return 'closed';
  if (cur) return 'dup';
  if (bet === null) { Q.zocks[rid] = { pass: true }; return 'ok'; }
  if (bet !== 'start') return 'bad';
  if (Q.zock === 'first' && Object.values(Q.zocks).some(z => !z.pass)) return 'taken';
  Q.zocks[rid] = { k: [], n: [], t: Date.now() }; return 'ok';
}
// Hoch pokern: bieten, Gebote schließen, Höchstbieter nennt, Spielleiter wertet richtig/falsch
export function pokerBid(st, rid, v) {
  const Q = st.q; if (!Q || Q.input !== 'poker' || !Q.pk || Q.pk.phase !== 'bid' || !Q.open) return 'closed';
  if (!st.roster.some(r => r.id === rid) || (st.leader && rid === st.leader)) return 'bad';
  v = Number(v); if (!Number.isInteger(v) || v < 1 || v > Q.pk.max) return 'bad';
  const old = Q.pk.bids[rid]; Q.pk.bids[rid] = { v, t: old && old.v === v ? old.t : Date.now() }; return 'ok';
}
export function pokerClose(st) {
  const Q = st.q; if (!Q || !Q.pk || Q.pk.phase !== 'bid') return false;
  const ids = Object.keys(Q.pk.bids); if (!ids.length) return false;
  Q.pk.order = ids.sort((a, b) => Q.pk.bids[b].v - Q.pk.bids[a].v || Q.pk.bids[a].t - Q.pk.bids[b].t);
  Q.pk.phase = 'name'; Q.pk.cur = 0; Q.pk.n = 0; Q.open = false; return true;
}
const pkSnap = P => JSON.stringify({ cur: P.cur, n: P.n, out: P.out, pts: P.pts, phase: P.phase });
export function pokerJudge(st, ok) {
  const Q = st.q, P = Q && Q.pk; if (!P || P.phase !== 'name' || P.cur >= P.order.length) return false;
  P.hist.push(pkSnap(P)); if (P.hist.length > 60) P.hist.shift();
  const B = P.order[P.cur], bid = id => P.bids[id].v, add = (id, d) => { P.pts[id] = (P.pts[id] || 0) + d; };
  if (ok) { P.n++; if (P.n >= bid(B)) { add(B, P.cur === 0 ? 3 : 2); P.phase = 'done'; } return true; }
  add(B, -1); P.out.push(B); P.cur++;
  if (P.cur < P.order.length && bid(P.order[P.cur]) <= P.n) { P.order.slice(P.cur).forEach(id => add(id, 1)); P.phase = 'done'; }
  else if (P.cur >= P.order.length) P.phase = 'done';
  return true;
}
export function pokerUndo(st) { const P = st.q && st.q.pk; if (!P || !P.hist.length) return false; const h = JSON.parse(P.hist.pop()); P.cur = h.cur; P.n = h.n; P.out = h.out; P.pts = h.pts; P.phase = h.phase; return true; }
export function pokerEnd(st) { const P = st.q && st.q.pk; if (!P || P.phase === 'done') return false; if (P.phase === 'bid') { st.q.open = false; } P.phase = 'done'; return true; }
const pkView = (st, me) => {
  const P = st.q.pk, nm = id => nameOf(st, id), rev = P.phase !== 'bid';
  return { phase: P.phase, max: P.max, mine: me && P.bids[me] ? P.bids[me].v : null, got: Object.keys(P.bids).length, n: P.n, cur: P.phase === 'name' && P.order[P.cur] ? { name: nm(P.order[P.cur]), bid: P.bids[P.order[P.cur]].v, me: P.order[P.cur] === me } : null,
    order: rev ? P.order.map(id => ({ name: nm(id), bid: P.bids[id].v, out: P.out.includes(id), me: id === me })) : null, pts: P.phase === 'done' ? Object.keys(P.pts).map(id => ({ id, name: nm(id), p: P.pts[id], me: id === me })) : null };
};
// Bluffen: Auswahlphase starten (Spielleiter schickt die richtige Antwort mit), Felder mischen, doppelte zusammenfassen
const bnorm = x => String(x).trim().toLowerCase().replace(/\s+/g, ' ');
export function bluffGo(st, correct) {
  const Q = st.q; if (!Q || Q.input !== 'bluff' || !Q.bl || Q.bl.phase !== 'write') return false;
  const c = clean(correct, 120); if (!c) return false;
  const fields = [{ t: c, by: [], ok: true }], cn = bnorm(c);
  Object.keys(Q.answers).sort((a, b) => Q.answers[a].t - Q.answers[b].t).forEach(rid => {
    const x = Q.answers[rid].v, n = bnorm(x); if (n === cn) return;
    const f = fields.find(y => !y.ok && bnorm(y.t) === n); if (f) f.by.push(rid); else fields.push({ t: x, by: [rid], ok: false });
  });
  if (fields.length < 2) return false;
  for (let i = fields.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [fields[i], fields[j]] = [fields[j], fields[i]]; }
  Q.bl.fields = fields; Q.bl.phase = 'pick'; Q.open = true; return true;
}
export function bluffPick(st, rid, i) {
  const Q = st.q; if (!Q || Q.input !== 'bluff' || !Q.bl || Q.bl.phase !== 'pick' || !Q.open) return 'closed';
  if (!st.roster.some(r => r.id === rid) || (st.leader && rid === st.leader)) return 'bad';
  if (Q.bl.picks[rid]) return 'dup';
  i = Number(i); if (!Number.isInteger(i) || i < 0 || i >= Q.bl.fields.length) return 'bad';
  Q.bl.picks[rid] = { v: i, t: Date.now() }; return 'ok';
}
export function bluffShow(st) { const Q = st.q; if (!Q || !Q.bl || Q.bl.phase !== 'pick') return false; Q.bl.phase = 'show'; Q.open = false; return true; }
/* Stellrad: Zwischenstand merken; beim Sperren (z. B. nach 10 s Druck) wird er eingeloggt */
export function draftDial(st, rid, v) {
  const Q = st.q; if (!Q || !Q.open || Q.input !== 'dial') return false;
  if (!st.roster.some(r => r.id === rid) || (st.leader && rid === st.leader) || Q.answers[rid] !== undefined) return false;
  let n = Number(v); if (!isFinite(n)) return false; n = Math.min(Q.est.max, Math.max(Q.est.min, n));
  Q.drafts = Q.drafts || {}; Q.drafts[rid] = n; return true;
}
// Entwurf (Text, Bluff, Reihenfolge): wird beim Schließen als Antwort übernommen, so wie er gerade ist. Leerer Text löscht den Entwurf.
export function draftAnswer(st, rid, v) {
  const Q = st.q; if (!Q || !Q.open) return false;
  if (Q.input === 'dial') return draftDial(st, rid, v);
  if (!['type', 'bluff', 'sort'].includes(Q.input)) return false;
  if (Q.input === 'bluff' && (!Q.bl || Q.bl.phase !== 'write')) return false;
  if (!st.roster.some(r => r.id === rid) || (st.leader && rid === st.leader) || Q.answers[rid] !== undefined) return false;
  Q.drafts = Q.drafts || {};
  if (Q.input === 'sort') { const n = (Q.items || []).length; if (!Array.isArray(v) || v.length !== n || !v.every(i => Number.isInteger(i) && i >= 0 && i < n) || new Set(v).size !== n) return false; Q.drafts[rid] = v.slice(); return true; }
  const x = clean(v, Q.input === 'bluff' ? 120 : 200); if (!x) { delete Q.drafts[rid]; return true; }
  Q.drafts[rid] = x; return true;
}
export const lockQuestion = st => {
  const Q = st.q; if (!Q) return;
  if (Q.open && Q.drafts) {
    for (const rid of Object.keys(Q.drafts)) {
      if (Q.answers[rid] !== undefined || !st.roster.some(r => r.id === rid)) continue;
      if (Q.input === 'dial') Q.answers[rid] = { v: Q.drafts[rid], t: Date.now() };
      else submitAnswer(st, rid, Q.drafts[rid]);
    }
  }
  Q.drafts = {}; Q.open = false;
};
export const openQuestion = st => { if (st.q) st.q.open = true; };
export const clearQuestion = st => { st.q = null; st.qshow = null; st.qres = null; st.qresp = null; st.qsol = ''; };
/* Mündliche Frage (Buzzer): Rätsel nur anzeigen, z. B. Emojis auf den Handys */
export function setQRes(st, r, p, sol) {
  if (!r || typeof r !== "object") { st.qres = null; st.qresp = null; st.qsol = ""; return true; }
  const o = {}; Object.keys(r).slice(0, 60).forEach(id => { if (r[id] === "ok" || r[id] === "no") o[String(id).slice(0, 24)] = r[id]; });
  const pp = {}; if (p && typeof p === "object") Object.keys(p).slice(0, 60).forEach(id => { const v = Number(p[id]); if (Number.isFinite(v) && v >= -1000 && v <= 1000) pp[String(id).slice(0, 24)] = Math.round(v * 100) / 100; });
  st.qres = o; st.qresp = pp; st.qsol = typeof sol === "string" ? sol.slice(0, 300) : ""; return true;
}
export function setFinal(st, list, meta) {
  st.finalMeta = meta && typeof meta === 'object' ? { n: clean(meta.n, 80), d: clean(meta.d, 10), p: clean(meta.p, 40) } : null;
  if (!Array.isArray(list)) { st.final = null; return true; }
  st.final = list.slice(0, 60).filter(x => x && typeof x === 'object').map(x => ({ id: clean(x.id, 24), rank: Math.max(1, Math.min(99, Number(x.rank) || 1)), pts: Math.round(Number(x.pts) * 10) / 10 || 0, c: [0, 1, 2].map(i => Math.max(0, Math.min(99, Number(x.c && x.c[i]) || 0))) })).filter(x => x.id);
  return true;
}
export function setNext(st, h) {
  if (!h || typeof h !== 'object') { st.nxt = null; return true; }
  const t = clean(h.t, 60), l = Array.isArray(h.l) ? h.l.slice(0, 6).map(x => clean(x, 120)).filter(Boolean) : [];
  st.nxt = t ? { t, l } : null; return true;
}
export function setQShow(st, q) {
  if (!q) { st.qshow = null; return true; }
  const o = { text: clean(q.text, 400), emoji: clean(q.emoji, 80), cat: clean(q.cat, 20), hint: clean(q.hint, 120) };
  if (!o.emoji && !o.text) { st.qshow = null; return true; }
  st.qshow = o; return true;
}
// Ergebnis: 'ok' | 'hand' (Bild muss vom Aufrufer abgelegt werden) | 'closed' | 'dup' | 'bad'
export function submitAnswer(st, rid, v) {
  const Q = st.q; if (!Q || !Q.open) return 'closed';
  if (!st.roster.some(r => r.id === rid) || (st.leader && rid === st.leader)) return 'bad';
  if (Q.answers[rid] !== undefined) return 'dup';
  if (Q.input === 'tap') { const i = Number(v); if (!Number.isInteger(i) || i < 0 || i >= Q.options.length || !Q.options[i]) return 'bad'; Q.answers[rid] = { v: i, t: Date.now() }; return 'ok'; }
  if (Q.input === 'sort') { const n = (Q.items || []).length; if (!Array.isArray(v) || v.length !== n || !v.every(i => Number.isInteger(i) && i >= 0 && i < n) || new Set(v).size !== n) return 'bad'; Q.answers[rid] = { v: v.slice(), t: Date.now() }; return 'ok'; }
  if (Q.input === 'bluff') { if (!Q.bl || Q.bl.phase !== 'write') return 'closed'; const x = clean(v, 120); if (!x) return 'bad'; Q.answers[rid] = { v: x, t: Date.now() }; return 'ok'; }
  if (Q.input === 'type') { const x = clean(v, 200); if (!x) return 'bad'; Q.answers[rid] = { v: x, t: Date.now() }; return 'ok'; }
  if (Q.input === 'dial') { let n = Number(v); if (!isFinite(n)) return 'bad'; n = Math.min(Q.est.max, Math.max(Q.est.min, n)); Q.answers[rid] = { v: n, t: Date.now() }; return 'ok'; }
  if (Q.input === 'hand') { if (typeof v !== 'string' || !v.startsWith('data:image/jpeg;base64,') || v.length > HAND_MAX) return 'bad'; Q.answers[rid] = { hand: true, t: Date.now() }; return 'hand'; }
  return 'bad';
}

/* ---- Spiel läuft: der Spielleiter bekommt die Steuerung ---- */
export function gameStart(st, rid, title, quiz) {
  if (!st.roster.some(r => r.id === rid)) return false;
  resetBuzz(st); clearQuestion(st); st.round.open = false;
  st.leader = rid; st.game = { title: clean(title, 60), at: Date.now(), quiz: quiz !== false, share: quiz !== false };
  return true;
}
export function gamePrep(st, rid, title, quiz) {
  if (st.game) return false;
  if (!rid) { st.prep = null; return true; }
  if (!st.roster.some(r => r.id === rid)) return false;
  st.prep = { rid, title: clean(title, 60), quiz: !!quiz }; return true;
}
export function gameShare(st, on, quiz) { if (!st.game) return false; st.game.share = !!on; if (quiz === true) st.game.quiz = true; return true; }
export function leadStart(st, rid) { if (!st.prep || st.prep.rid !== rid) return false; const t = st.prep.title, q = st.prep.quiz; st.prep = null; return gameStart(st, rid, t, q); }
export function resultSet(st, rid, places) {
  if (!st.game || st.leader !== rid || !Array.isArray(places)) return false;
  if (places.includes(rid)) return false;
  const p = [0, 1, 2].map(i => { const id = places[i]; return id && st.roster.some(r => r.id === id) ? String(id) : null; });
  if (new Set(p.filter(Boolean)).size !== p.filter(Boolean).length) return false;
  st.result = { title: st.game.title, places: p }; gameEnd(st); return true;
}
export function resultClear(st) { st.result = null; }
export function gameEnd(st) { st.prep = null; st.leader = null; st.game = null; resetBuzz(st); st.round.open = false; clearQuestion(st); st.stage = null; st.stimer = null; st.nxt = null; }
export const isLeader = (st, rid) => !!(rid && st.leader && st.leader === rid);

/* ---- Einwurf (geheim hinterlegtes Quiz) ---- */
// Die Teilstücke selbst liegen im Speicher des Servers; hier stehen nur die Eckdaten.
export function dropStart(st, rid, m) {
  if (!rid || !m) return 'bad';
  const n = Number(m.n), bytes = Number(m.bytes);
  if (!Number.isInteger(n) || n < 1 || n > 130 || !(bytes > 0) || bytes > DROP_MAX) return 'bad';
  const name = clean(m.name, 60); if (!name) return 'bad';
  st.drops = st.drops || {};
  st.drops[rid] = { name, bytes, n, qn: Math.max(0, Math.min(999, Number(m.qn) || 0)), have: [], at: Date.now(), done: false };
  return 'ok';
}
export function dropChunk(st, rid, i, d) {
  const x = st.drops && st.drops[rid]; if (!x || x.done) return 'bad';
  if (!Number.isInteger(i) || i < 0 || i >= x.n || typeof d !== 'string' || !d.length || d.length > CHUNK_MAX) return 'bad';
  if (!x.have.includes(i)) x.have.push(i);
  if (x.have.length === x.n) x.done = true;
  return x.done ? 'done' : 'ok';
}
export function dropDel(st, rid) { if (st.drops) delete st.drops[rid]; }
export function dropInfo(st, rid) {
  const x = st.drops && st.drops[rid];
  return x && x.done ? { has: true, name: x.name, qn: x.qn, bytes: x.bytes, n: x.n, at: x.at } : { has: false };
}

const nameOf = (st, id) => (st.roster.find(r => r.id === id) || {}).name || '?';

export function viewForPlayer(st, dev, alive) {
  const me = ridOf(st, dev), R = st.round, gs = groups(st), ans = answering(st);
  let mine = null;
  if (me) {
    const g = gs.find(x => x.ids.includes(me));
    if (g) mine = { rank: g.start + 1, answering: ans.includes(me), wrong: R.wrong.includes(me) };
  }
  const out = {
    t: 'state', me, kind: st.kind || 'quiz', drop: me ? dropInfo(st, me) : null, game: st.game ? { title: st.game.title, leader: nameOf(st, st.leader), mine: !!me && me === st.leader, quiz: st.game.quiz !== false } : null, prep: st.prep && !st.game ? { title: st.prep.title, quiz: st.prep.quiz, mine: !!me && me === st.prep.rid } : null,
    roster: st.roster.map(r => ({ id: r.id, name: r.name, emoji: r.emoji, color: r.color, taken: !!st.claims[r.id] && (!alive || alive(st.claims[r.id])), back: !!st.claims[r.id] && !!alive && !alive(st.claims[r.id]) && st.claims[r.id] !== dev, mine: r.id === me, lead: !!st.leader && r.id === st.leader })),
    round: { no: R.no, open: R.open, mine, answering: ans.map(i => nameOf(st, i)), anyBuzz: R.buzzes.length > 0 },
    qshow: st.qshow || null,
    nxt: !st.q && st.nxt ? st.nxt : null,
    final: st.final || null,
    finalMeta: st.finalMeta || null,
    q: st.q ? { no: st.q.no, input: st.q.input, text: st.q.text, emoji: st.q.emoji || '', cat: st.q.cat || '', hint: st.q.hint || '', options: st.q.options || null, items: st.q.items || null, est: st.q.est || null, open: st.q.open, fast: !!st.q.fast, zock: st.q.zock ? { ztip: st.q.ztip || 'any', tips: zockTipsOpen(st), mode: st.q.zock, taken: Object.values(st.q.zocks).some(z => !z.pass), done: !!(me && st.q.zocks[me]), mine: me && st.q.zocks[me] && !st.q.zocks[me].pass ? st.q.zocks[me] : null } : null, pos: me && st.q.answers[me] ? 1 + Object.keys(st.q.answers).filter(i => st.q.answers[i].t < st.q.answers[me].t).length : null, mine: me ? st.q.answers[me] !== undefined : false, v: me && st.q.answers[me] && !st.q.answers[me].hand ? st.q.answers[me].v : null } : null,
  };
  if (out.q) { out.q.rev = !!st.qres; out.q.res = me && st.qres ? st.qres[me] || null : null; out.q.rp = me && st.qres && st.qresp && st.qresp[me] !== undefined ? st.qresp[me] : null; out.q.sol = st.qres ? st.qsol || '' : ''; }
  if (out.q && st.q.input === 'poker' && st.q.pk) { out.q.pk = pkView(st, me); out.q.mine = !!(me && st.q.pk.bids[me]); out.q.v = out.q.pk.mine; }
  if (out.q && st.q.input === 'bluff') {
    const B = st.q.bl, ph = B.phase, nm = id => nameOf(st, id);
    out.q.bl = { phase: ph, fields: ph === 'pick' ? B.fields.map(f => f.t) : ph === 'show' ? B.fields.map(f => ({ t: f.t, ok: f.ok, by: f.by.map(nm), picked: Object.keys(B.picks).filter(r => B.picks[r].v === B.fields.indexOf(f)).map(nm) })) : null, pick: me && B.picks[me] ? B.picks[me].v : null };
    if (ph === 'write') { out.q.mine = !!(me && st.q.answers[me]); out.q.v = me && st.q.answers[me] ? st.q.answers[me].v : null; } else { out.q.mine = !!(me && B.picks[me]) || ph === 'show'; out.q.v = null; }
  }
  return out;
}

export function viewForHost(st, online, hand) {
  const R = st.round, ans = new Set(answering(st)), wrong = new Set(R.wrong), t0 = R.buzzes.length ? R.buzzes[0].t : 0;
  const gs = groups(st);
  return {
    t: 'host', kind: st.kind || 'quiz', result: st.result || null, leader: st.leader || null, game: st.game || null, prep: st.prep || null, round: { no: R.no, open: R.open },
    roster: st.roster.map(r => ({ id: r.id, name: r.name, emoji: r.emoji, color: r.color, taken: !!st.claims[r.id] && !(st.leader && r.id === st.leader), lead: !!st.leader && r.id === st.leader, online: online ? online.has(st.claims[r.id]) : false, guest: !!r.guest })),
    buzzes: R.buzzes.map((b, i) => ({ id: b.id, name: nameOf(st, b.id), dt: Math.round(b.t - t0), rtt: b.rtt, rank: gs.find(g => g.ids.includes(b.id)).start + 1, answering: ans.has(b.id), wrong: wrong.has(b.id) })),
    q: st.q ? { no: st.q.no, input: st.q.input, open: st.q.open, fast: !!st.q.fast, est: st.q.est || null, zock: st.q.zock || null, zocks: st.q.zocks || null, pk: st.q.pk ? Object.assign(pkView(st, null), { ids: st.q.pk.order.map(id => id), bids: Object.keys(st.q.pk.bids).map(id => ({ id, name: nameOf(st, id), v: st.q.pk.bids[id].v })), hist: st.q.pk.hist.length, ptsById: st.q.pk.pts, curId: st.q.pk.order[st.q.pk.cur] || null }) : null, bl: st.q.bl ? { phase: st.q.bl.phase, fields: st.q.bl.fields.map(f => ({ t: f.t, ok: f.ok, by: f.by.map(id => ({ id, name: nameOf(st, id) })) })), picks: Object.keys(st.q.bl.picks).map(id => ({ id, name: nameOf(st, id), v: st.q.bl.picks[id].v })) } : null,
      answers: Object.keys(st.q.answers).map(id => { const a = st.q.answers[id]; return { id, name: nameOf(st, id), v: a.hand ? ((hand && hand[id]) || null) : a.v, t: a.t }; }).sort((x, y) => x.t - y.t) } : null,
  };
}

/* Begrenzung pro Verbindung (Token-Eimer): schützt vor Nachrichtenfluten. Normale Nutzung bleibt weit darunter. */
export const RATE_PLAYER = { cap: 80, per: 40 }, RATE_HOST = { cap: 200, per: 100 };
export function rateOk(b, host, now) {
  const r = host ? RATE_HOST : RATE_PLAYER;
  b.n = Math.min(r.cap, (b.n === undefined ? r.cap : b.n) + (now - (b.t || now)) / 1000 * r.per); b.t = now;
  if (b.n < 1) return false; b.n -= 1; return true;
}
