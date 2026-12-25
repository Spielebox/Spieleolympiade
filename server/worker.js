// Spieleolympiade-Server: Cloudflare Worker + Durable Object (ein Raum pro Code)
import { DurableObject } from "cloudflare:workers";
import * as L from "./logic.js";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // ohne I, O, 0, 1
const rnd = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; };
const makeCode = () => Array.from(rnd(4), (b) => ALPHA[b % ALPHA.length]).join("");
const makeKey = () => Array.from(rnd(16), (b) => b.toString(16).padStart(2, "0")).join("");
const LIFETIME = 24 * 3600 * 1000;
const LEADER_OPS = new Set(["open", "lock", "unlock", "reset", "wrong", "markWrong", "ask", "stage", "stageimg", "stageaud", "stimer", "qlock", "qopen", "qclear", "qshow", "nxt", "qres", "final", "gameend", "gshare", "bgo", "bshow", "pclose", "pjudge", "pundo", "pend"]);
const OLY_LIFETIME = 90 * 24 * 3600 * 1000;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/ping") return json({ ok: true, t: Date.now() });

    if (url.pathname === "/room" && req.method === "POST") {
      const key = makeKey();
      let kind = "quiz"; try { const b = await req.json(); if (b && b.kind === "oly") kind = "oly"; } catch (e) {}
      for (let i = 0; i < 8; i++) {
        const code = makeCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const r = await stub.fetch("https://room/init", { method: "POST", body: JSON.stringify({ key, kind }) });
        if (r.status === 200) return json({ code, key });
      }
      return json({ error: "busy" }, 503);
    }

    const m = url.pathname.match(/^\/room\/([A-Z0-9]{4})\/ws$/);
    if (m && req.headers.get("Upgrade") === "websocket") {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1]));
      return stub.fetch(req);
    }
    return new Response("Spieleolympiade-Server läuft", { status: 200, headers: CORS });
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rate = new WeakMap(); this.seen = new Map(); this.wokeAt = Date.now();
    this.hdraft = { no: 0, d: {} };
    this.st = null;
    this.hand = {};
    this.simg = null;
    this.saud = null;
    ctx.blockConcurrencyWhile(async () => {
      this.st = (await ctx.storage.get("st")) || null;
      this.simg = (await ctx.storage.get("si")) || null;
      { const n = (await ctx.storage.get("san")) || 0; let a = ""; for (let i = 0; i < n; i++) a += (await ctx.storage.get("sa:" + i)) || ""; this.saud = n && a.startsWith("data:audio/") ? a : null; }
      const h = await ctx.storage.list({ prefix: "h:" });
      h.forEach((v, k) => { this.hand[k.slice(2)] = v; });
    });
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/init") {
      if (this.st) return new Response("exists", { status: 409 });
      const { key, kind } = await req.json();
      this.st = L.newState(String(key), Date.now(), kind);
      await this.save();
      return new Response("ok");
    }
    if (!this.st) return new Response("Raum nicht gefunden", { status: 404 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async save() {
    await this.ctx.storage.put("st", this.st);
    await this.ctx.storage.setAlarm(Date.now() + (this.st && this.st.kind === "oly" ? OLY_LIFETIME : LIFETIME));
  }

  async clearHand() {
    const keys = Object.keys(this.hand).map((id) => "h:" + id);
    this.hand = {};
    if (keys.length) await this.ctx.storage.delete(keys);
  }

  async dropClear(rid) {
    const x = this.st.drops && this.st.drops[rid]; const n = x ? x.n : 140;
    const keys = []; for (let i = 0; i < n; i++) keys.push("d:" + rid + ":" + i);
    await this.ctx.storage.delete(keys);
    L.dropDel(this.st, rid);
  }

  async alarm() {
    this.getSockets().forEach((ws) => { try { ws.close(1000, "Raum abgelaufen"); } catch (e) {} });
    await this.ctx.storage.deleteAll();
    this.st = null;
  }

  getSockets() { return this.ctx.getWebSockets(); }
  att(ws) { try { return ws.deserializeAttachment() || {}; } catch (e) { return {}; } }
  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch (e) {} }

  /* Ist das Gerät, das einen Namen belegt, noch wirklich da? (Verbindung offen und in den letzten 15 s etwas gesendet; Handys pingen alle 3 s) */
  aliveFn() {
    const on = this.onlineDevs(), now = Date.now();
    return (dev) => { if (!on.has(dev)) return false; const t = this.seen.get(dev); return t ? now - t < 15000 : now - this.wokeAt < 15000; };
  }
  onlineDevs() {
    const s = new Set();
    this.getSockets().forEach((ws) => { const a = this.att(ws); if (a.role === "player" && a.dev) s.add(a.dev); });
    return s;
  }

  broadcast() {
    if (!this.st) return;
    const online = this.onlineDevs(), alive = this.aliveFn();
    this.getSockets().forEach((ws) => {
      const a = this.att(ws);
      if (a.role === "host") this.send(ws, L.viewForHost(this.st, online, this.hand));
      else if (a.role === "player") {
        this.send(ws, L.viewForPlayer(this.st, a.dev, alive));
        if (L.isLeader(this.st, L.ridOf(this.st, a.dev))) this.send(ws, L.viewForHost(this.st, online, this.hand));
      }
      else if (a.role === "stage") this.send(ws, this.stageMsg(false));
    });
  }

  stageMsg(withImg) {
    const tm = this.st.stimer ? { dur: this.st.stimer.dur, el: Date.now() - this.st.stimer.start } : null;
    const o = { t: "stage", s: this.st.stage || null, tm };
    if (withImg) { o.img = this.simg || null; o.aud = this.saud || null; }
    return o;
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 220000 || !this.st) return;
    { let b = this.rate.get(ws); if (!b) { b = {}; this.rate.set(ws, b); } if (!L.rateOk(b, this.att(ws).role === "host", Date.now())) return; }
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const now = Date.now();
    { const a0 = this.att(ws); if (a0.role === "player" && a0.dev) this.seen.set(a0.dev, now); }
    if (m.t === "ping") { this.send(ws, { t: "pong", c: m.c, s: now }); return; }

    let a = this.att(ws);
    if (m.t === "hello") {
      if (m.role === "host") {
        if (m.key !== this.st.hostKey) { this.send(ws, { t: "error", e: "key" }); return; }
        a = { role: "host" };
      } else if (m.role === "stage") {
        ws.serializeAttachment({ role: "stage" });
        this.send(ws, this.stageMsg(true));
        return;
      } else {
        const dev = String(m.dev || "").slice(0, 40); if (!dev) return;
        a = { role: "player", dev }; this.seen.set(dev, now);
      }
      ws.serializeAttachment(a);
      this.broadcast();
      return;
    }
    if (!a.role || a.role === "stage") return;
    if (a.role === "player" && LEADER_OPS.has(m.t) && L.isLeader(this.st, L.ridOf(this.st, a.dev))) a = { role: "host", leader: true };
    if (a.role !== "host" && raw.length > (m.t === "dropchunk" ? 130000 : 20000)) return;

    let changed = false;
    if (a.role === "host") {
      switch (m.t) {
        case "roster": changed = L.setRoster(this.st, m.list); break;
        case "open": L.openRound(this.st, now); changed = true; break;
        case "lock": L.closeRound(this.st); changed = true; break;
        case "unlock": L.reopen(this.st); changed = true; break;
        case "reset": L.resetBuzz(this.st); changed = true; break;
        case "wrong": L.wrongNext(this.st); changed = true; break;
        case "markWrong": L.markWrong(this.st, Array.isArray(m.ids) ? m.ids.map(String) : []); changed = true; break;
        case "ask": { const ok = L.askQuestion(this.st, m.q, now); if (ok) { await this.clearHand(); changed = true; } else this.send(ws, { t: "error", e: "badq" }); break; }
        case "bgo": { if (L.bluffGo(this.st, m.correct)) changed = true; else this.send(ws, { t: "error", e: "badbluff" }); break; }
        case "bshow": changed = L.bluffShow(this.st); break;
        case "pclose": if (L.pokerClose(this.st)) changed = true; else this.send(ws, { t: "error", e: "nobids" }); break;
        case "pjudge": changed = L.pokerJudge(this.st, !!m.ok); break;
        case "pundo": changed = L.pokerUndo(this.st); break;
        case "pend": changed = L.pokerEnd(this.st); break;
        case "stage": { if (m.s && typeof m.s === "object" && JSON.stringify(m.s).length < 30000) { this.st.stage = m.s; changed = true; } break; }
        case "stageaud": {
          const n = Number(m.n) | 0, old = (await this.ctx.storage.get("san")) || 0;
          const publish = () => this.getSockets().forEach((s2) => { if (this.att(s2).role === "stage") this.send(s2, { t: "stage", s: this.st.stage || null, tm: null, aud: this.saud, kaud: true }); });
          if (n === 0) {
            for (let i = 0; i < old; i++) await this.ctx.storage.delete("sa:" + i);
            await this.ctx.storage.delete("san"); this.saud = null; this.audIn = null; publish();
          } else if (n >= 1 && n <= 7 && Number.isInteger(m.i) && m.i >= 0 && m.i < n && typeof m.d === "string" && m.d.length <= 100000) {
            if (m.i === 0) { if (!m.d.startsWith("data:audio/")) break; this.audIn = { n, parts: [] }; }
            const A = this.audIn; if (!A || A.n !== n || A.parts.length !== m.i) break;
            A.parts.push(m.d);
            if (A.parts.length === n) {
              for (let i = 0; i < old; i++) await this.ctx.storage.delete("sa:" + i);
              for (let i = 0; i < n; i++) await this.ctx.storage.put("sa:" + i, A.parts[i]);
              await this.ctx.storage.put("san", n); this.saud = A.parts.join(""); this.audIn = null; publish();
            }
          }
          break;
        }
        case "stageimg": {
          const v = m.v;
          if (v === null || (typeof v === "string" && v.startsWith("data:image/jpeg;base64,") && v.length <= 150000)) {
            this.simg = v;
            if (v) await this.ctx.storage.put("si", v); else await this.ctx.storage.delete("si");
            this.getSockets().forEach((s2) => { if (this.att(s2).role === "stage") this.send(s2, { t: "stage", s: this.st.stage || null, tm: null, img: v, keep: true }); });
          }
          break;
        }
        case "stimer": {
          if (m.stop) { this.st.stimer = null; changed = true; }
          else { const d = Number(m.dur); if (isFinite(d) && d > 0 && d <= 3600) { this.st.stimer = { dur: d, start: now }; changed = true; } }
          break;
        }
        case "qlock": {
          const Q = this.st.q;
          if (Q && Q.open && Q.input === "hand" && this.hdraft.no === Q.no) {
            for (const rid of Object.keys(this.hdraft.d)) { const img = this.hdraft.d[rid]; if (L.submitAnswer(this.st, rid, img) === "hand") { this.hand[rid] = img; await this.ctx.storage.put("h:" + rid, img); } }
          }
          this.hdraft = { no: 0, d: {} };
          L.lockQuestion(this.st); changed = true; break;
        }
        case "qshow": L.setQShow(this.st, m.q); changed = true; break;
        case "nxt": L.setNext(this.st, m.h); changed = true; break;
        case "qopen": L.openQuestion(this.st); changed = true; break;
        case "qres": L.setQRes(this.st, m.r, m.p, m.sol); changed = true; break;
        case "final": L.setFinal(this.st, m.list, m.meta); changed = true; break;
        case "qclear": L.clearQuestion(this.st); await this.clearHand(); changed = true; break;
        case "dropinfo": { const id = String(m.id); this.send(ws, { t: "dropinfo", id, ...L.dropInfo(this.st, id) }); break; }
        case "dropget": {
          const id = String(m.id), inf = L.dropInfo(this.st, id);
          if (!inf.has) { this.send(ws, { t: "dropdata", id, none: true }); break; }
          for (let i = 0; i < inf.n; i++) this.send(ws, { t: "dropdata", id, i, n: inf.n, d: await this.ctx.storage.get("d:" + id + ":" + i) });
          break;
        }
        case "dropclear": await this.dropClear(String(m.id)); changed = true; break;
        case "gamestart": { if (L.gameStart(this.st, String(m.id), m.title)) { await this.clearHand(); changed = true; } else this.send(ws, { t: "error", e: "game-bad" }); break; }
        case "resultclear": { L.resultClear(this.st); changed = true; break; }
        case "gameprep": { if (L.gamePrep(this.st, m.id ? String(m.id) : null, m.title, m.quiz)) changed = true; break; }
        case "gshare": { if (L.gameShare(this.st, m.on, m.quiz === true)) changed = true; break; }
        case "gameend": L.gameEnd(this.st); await this.clearHand(); changed = true; break;
        case "kick": delete this.st.claims[String(m.id)]; changed = true; break;
        case "end": await this.alarm(); return;
      }
    } else if (a.role === "player") {
      switch (m.t) {
        case "claim": { const r = L.claim(this.st, a.dev, String(m.id), this.aliveFn()); if (r !== "ok") this.send(ws, { t: "error", e: r }); changed = true; break; }
        case "guest": { const r = L.addGuest(this.st, a.dev, m.name); if (r !== "ok") this.send(ws, { t: "error", e: r }); changed = true; break; }
        case "dropstart": {
          const rid = L.ridOf(this.st, a.dev); if (!rid) break;
          if (this.st.kind !== "oly") { this.send(ws, { t: "error", e: "drop-kind" }); break; }
          await this.dropClear(rid);
          const r = L.dropStart(this.st, rid, m);
          if (r !== "ok") this.send(ws, { t: "error", e: "drop-bad" });
          changed = true; break;
        }
        case "dropchunk": {
          const rid = L.ridOf(this.st, a.dev); if (!rid) break;
          const r = L.dropChunk(this.st, rid, m.i, m.d);
          if (r === "bad") { this.send(ws, { t: "error", e: "drop-bad" }); break; }
          await this.ctx.storage.put("d:" + rid + ":" + m.i, m.d);
          changed = r === "done"; if (r === "ok") await this.save();
          break;
        }
        case "result": { const rid = L.ridOf(this.st, a.dev); if (rid && L.resultSet(this.st, rid, m.places)) { await this.clearHand(); changed = true; } break; }
        case "leadstart": { const rid = L.ridOf(this.st, a.dev); if (rid && L.leadStart(this.st, rid)) { await this.clearHand(); changed = true; } break; }
        case "dropmine": {
          const rid = L.ridOf(this.st, a.dev), inf = rid ? L.dropInfo(this.st, rid) : { has: false };
          if (!inf.has) { this.send(ws, { t: "dropdata", id: rid, none: true }); break; }
          for (let i = 0; i < inf.n; i++) this.send(ws, { t: "dropdata", id: rid, i, n: inf.n, d: await this.ctx.storage.get("d:" + rid + ":" + i) });
          break;
        }
        case "dropdel": { const rid = L.ridOf(this.st, a.dev); if (rid) { await this.dropClear(rid); changed = true; } break; }
        case "release": L.release(this.st, a.dev); changed = true; break;
        case "answer": {
          const rid = L.ridOf(this.st, a.dev); if (!rid) break;
          const r = L.submitAnswer(this.st, rid, m.v);
          if (r === "hand") { this.hand[rid] = m.v; await this.ctx.storage.put("h:" + rid, m.v); changed = true; }
          else if (r === "ok") changed = true;
          else this.send(ws, { t: "error", e: "ans-" + r });
          break;
        }
        case "draft": {
          const rid = L.ridOf(this.st, a.dev); if (!rid) break;
          const Q = this.st.q;
          if (m.hand && m.v === "") { if (this.hdraft.no === (Q && Q.no)) delete this.hdraft.d[rid]; }
          else if (m.hand) {
            if (Q && Q.open && Q.input === "hand" && !Q.answers[rid] && !(this.st.leader && rid === this.st.leader) && typeof m.v === "string" && m.v.startsWith("data:image/jpeg;base64,") && m.v.length <= L.HAND_MAX) {
              if (this.hdraft.no !== Q.no) this.hdraft = { no: Q.no, d: {} };
              this.hdraft.d[rid] = m.v;
            }
          } else L.draftAnswer(this.st, rid, m.v);
          break;
        }
        case "zock": {
          const rid = L.ridOf(this.st, a.dev); if (!rid) break;
          const r = L.submitZock(this.st, rid, m.bet === undefined ? null : m.bet);
          if (r === "ok") changed = true; else this.send(ws, { t: "error", e: "zock-" + r });
          break;
        }
        case "bpick": {
          const rid = L.ridOf(this.st, a.dev); if (!rid) break;
          const r = L.bluffPick(this.st, rid, m.i);
          if (r === "ok") changed = true; else this.send(ws, { t: "error", e: "bpick-" + r });
          break;
        }
        case "pbid": {
          const rid = L.ridOf(this.st, a.dev); if (!rid) break;
          const r = L.pokerBid(this.st, rid, m.v);
          if (r === "ok") changed = true; else this.send(ws, { t: "error", e: "pbid-" + r });
          break;
        }
        case "buzz": { const rid = L.ridOf(this.st, a.dev); if (rid) changed = L.buzz(this.st, rid, m.ts, now, m.rtt); break; }
      }
    }
    if (changed) { await this.save(); this.broadcast(); }
  }

  async webSocketClose(ws) { try { ws.close(); } catch (e) {} this.broadcast(); }
  async webSocketError(ws) { this.broadcast(); }
}
