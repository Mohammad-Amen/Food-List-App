/// <reference types="node" />
// Randomised convergence test: owner O and recipient R, lossy / duplicating / reordering relay.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyOp, effectiveNotFound, hlcNext, hlcObserve, listKey, makeSeenOp, makeSendOp, makeStateOp, parseOp,
} from '../src/lib/sync/applyOp.ts';
import type { ApplyCtx, Content, ListDoc, Op } from '../src/lib/sync/applyOp.ts';
import { canCheckItems, canEditItems, canMarkNotFound, canMarkSeen, canRenameList } from '../src/lib/permissions.ts';

const O = 'ownerUid000000000000000001';
const R = 'recipUid000000000000000002';
const names = new Map([[O, 'owner#0001'], [R, 'recip#0002']]);
const LID = 'list0000000000000001';
const KEY = listKey(O, LID);

function mulberry32(a: number) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Msg { id: string; from: string; to: string; raw: unknown; serverAt: number }
interface Phone { uid: string; skew: number; docs: Map<string, ListDoc>; hlc: number; deferred: Msg[]; frozenAtSeen: string | null }
interface Mode { reorder: boolean; dup: number; loss: number; antiEntropy: boolean; healOnUnknown?: boolean }

const NAMES = ['milk', 'bread', 'eggs', 'rice', 'tea', 'oil'];
const CATS = ['dairy', 'bakery', 'pantry', 'other'];

function view(d: ListDoc | undefined) {
  if (!d) return null;
  const items = [...d.items.values()].filter((i) => !i.deleted).sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((i) => ({ id: i.id, c: i.content, ch: i.tick.checked, by: i.tick.checkedBy, nf: effectiveNotFound(i), a: i.addedBy, t: i.createdAt }));
  return { status: d.list.status, title: d.list.title, seenAt: d.list.seenAt, items };
}
const contentView = (d: ListDoc) => JSON.stringify({ t: d.list.title, i: view(d)!.items.map((x) => [x.id, x.c]) });

export function simulate(seed: number, mode: Mode, steps = 80) {
  const rnd = mulberry32(seed);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  let t = Date.UTC(2026, 9, 1);
  const mk = (uid: string): Phone => ({ uid, skew: Math.round((rnd() - 0.5) * 12 * 3600_000), docs: new Map(), hlc: 0, deferred: [], frozenAtSeen: null });
  const P: Record<string, Phone> = { [O]: mk(O), [R]: mk(R) };
  const chan: Record<string, Msg[]> = { [O]: [], [R]: [] };
  const delivered: Msg[] = [];
  let seq = 0;
  let ids = 0;

  const send = (from: string, to: string, op: Op) =>
    chan[to].push({ id: `${from}_${seq++}`, from, to, raw: JSON.parse(JSON.stringify(op)), serverAt: t });

  function local(p: Phone, build: (at: number, d: ListDoc | null) => Op) {
    const peer = p.uid === O ? R : O;
    const d = p.docs.get(KEY) ?? null;
    const at = hlcNext(p.hlc, t + p.skew);
    const op = build(at, d);
    const ctx: ApplyCtx = { me: p.uid, from: p.uid, to: peer, serverAt: null, names };
    const res = applyOp(d, op, ctx);
    if (res.kind === 'rejected' || res.kind === 'defer') throw new Error(`local ${op.type} ${JSON.stringify(res)}`);
    p.hlc = at;
    const after = res.kind === 'applied' ? res.doc : d!;
    if (res.kind === 'applied') p.docs.set(KEY, res.doc);
    if (op.type === 'list.seen') p.frozenAtSeen = contentView(after);
    if (after.list.status !== 'draft') send(p.uid, peer, op);
  }

  function receive(m: Msg) {
    const p = P[m.to];
    const op = parseOp(m.raw);
    if (!op) throw new Error('parse ' + JSON.stringify(m.raw));
    const k = listKey(op.owner, op.listId);
    const d = p.docs.get(k) ?? null;
    const res = applyOp(d, op, { me: p.uid, from: m.from, to: m.to, serverAt: m.serverAt, names });
    if (res.kind === 'defer') { p.deferred.push(m); return; }
    if (res.kind === 'rejected' && res.reason === 'unknown-item' && mode.healOnUnknown && d) {
      const at = hlcNext(p.hlc, t + p.skew); p.hlc = at;
      send(p.uid, m.from, makeStateOp(d, at, true));
    }
    if (res.kind === 'applied') {
      p.docs.set(k, res.doc);
      p.hlc = hlcObserve(p.hlc, op);
      if (res.created) { const q = p.deferred; p.deferred = []; q.forEach(receive); }
    }
    if ((res.kind === 'applied' || res.kind === 'noop') && res.reply) {
      const at = hlcNext(p.hlc, t + p.skew); p.hlc = at;
      send(p.uid, m.from, makeStateOp(p.docs.get(k)!, at, false));
    }
  }

  // Owner builds a draft locally and sends it.
  const o = P[O];
  const t0 = hlcNext(0, t + o.skew); o.hlc = t0;
  o.docs.set(KEY, {
    list: { id: LID, ownerId: O, ownerName: names.get(O)!, recipientId: null, recipientName: null, status: 'draft',
      title: 'groceries', titleAt: { at: t0, by: O }, createdAt: t0, sentAt: null, seenAt: null },
    items: new Map(),
  });
  const content = (): Content => ({ name: pick(NAMES), quantity: 1 + Math.floor(rnd() * 3), unit: '', note: pick(['', 'big']), category: pick(CATS) });
  for (let i = 0; i < 3; i++) local(o, (at) => ({ type: 'item.add', listId: LID, owner: O, at, itemId: `i${ids++}`, createdAt: at, content: content() }));
  local(o, (at, d) => makeSendOp(d!, at));

  for (let s = 0; s < steps; s++) {
    t += Math.floor(rnd() * 120_000);
    if (rnd() < 0.5) {
      // deliver something
      const to = pick([O, R]);
      const q = chan[to];
      if (q.length) {
        const idx = mode.reorder ? Math.floor(rnd() * q.length) : 0;
        const [m] = q.splice(idx, 1);
        if (rnd() < mode.loss) continue;                      // expired before delivery
        receive(m); delivered.push(m);
      } else if (delivered.length && rnd() < mode.dup) {
        const m = pick(delivered);                            // outbox retry after the receiver consumed + deleted it
        chan[m.to].push({ ...m, serverAt: t });
      }
      continue;
    }
    const p = P[pick([O, R])];
    const d = p.docs.get(KEY);
    if (!d) continue;
    const L = d.list;
    const alive = [...d.items.values()].filter((i) => !i.deleted);
    const acts: (() => void)[] = [];
    if (canEditItems(L, p.uid)) {
      acts.push(() => local(p, (at) => ({ type: 'item.add', listId: LID, owner: O, at, itemId: `i${ids++}`, createdAt: at, content: content() })));
      if (alive.length) {
        acts.push(() => {
          const it = pick(alive); const c = content();
          const replaces = effectiveNotFound(it) && (c.name !== it.content.name || c.note !== it.content.note);
          local(p, (at) => ({ type: 'item.edit', listId: LID, owner: O, at, itemId: it.id, content: c, replaces }));
        });
        acts.push(() => local(p, (at) => ({ type: 'item.del', listId: LID, owner: O, at, itemId: pick(alive).id })));
      }
    }
    if (canRenameList(L, p.uid)) acts.push(() => local(p, (at) => ({ type: 'list.rename', listId: LID, owner: O, at, title: pick(['a', 'b', 'c']) })));
    if (canCheckItems(L, p.uid) && alive.length) {
      acts.push(() => { const it = pick(alive); local(p, (at) => ({ type: 'item.tick', listId: LID, owner: O, at, itemId: it.id, checked: !it.tick.checked })); });
    }
    if (canMarkNotFound(L, p.uid)) {
      const cands = alive.filter((i) => !i.tick.checked || effectiveNotFound(i));
      if (cands.length) acts.push(() => { const it = pick(cands); local(p, (at) => ({ type: 'item.notFound', listId: LID, owner: O, at, itemId: it.id, notFound: !effectiveNotFound(it) })); });
    }
    if (canMarkSeen(L, p.uid) && rnd() < 0.25) acts.push(() => local(p, (at, dd) => makeSeenOp(dd!, at)));
    if (acts.length) pick(acts)();
  }

  const drain = () => {
    for (let guard = 0; guard < 10_000 && (chan[O].length || chan[R].length); guard++) {
      t += 1000;
      const to = chan[O].length ? O : R;
      receive(chan[to].shift()!);
    }
  };
  drain();
  if (mode.antiEntropy) {
    // Sweep-triggered resend / sync.request: each side pushes its state with want=true.
    for (const p of [P[O], P[R]]) {
      const d = p.docs.get(KEY);
      if (!d || d.list.status === 'draft') continue;
      const at = hlcNext(p.hlc, t + p.skew); p.hlc = at;
      send(p.uid, p.uid === O ? R : O, makeStateOp(d, at, true));
    }
    drain();
  }
  return { O: P[O], R: P[R] };
}

function check(seed: number, mode: Mode) {
  const { O: po, R: pr } = simulate(seed, mode);
  const vo = view(po.docs.get(KEY)), vr = view(pr.docs.get(KEY));
  assert.deepEqual(vo, vr, `seed ${seed} ${JSON.stringify(mode)}`);
  for (const d of [po.docs.get(KEY), pr.docs.get(KEY)]) {
    if (!d) continue;
    for (const i of d.items.values()) assert.ok(!(i.tick.checked && i.tick.notFound), 'checked and not-found');
    if (d.list.status === 'seen') assert.equal(contentView(d), pr.frozenAtSeen, `seed ${seed}: content changed after seen`);
  }
  return vo?.status;
}

test('FIFO + duplicates, no loss: converges without anti-entropy', () => {
  const stat: Record<string, number> = {};
  for (let seed = 1; seed <= 3000; seed++) {
    const s = check(seed, { reorder: false, dup: 0.3, loss: 0, antiEntropy: false }) ?? 'none';
    stat[s] = (stat[s] ?? 0) + 1;
  }
  assert.ok((stat.seen ?? 0) > 300 && (stat.sent ?? 0) > 300, JSON.stringify(stat));
});

test('reordering + duplicates + loss: converges after one list.state exchange', () => {
  for (let seed = 1; seed <= 3000; seed++) check(seed, { reorder: true, dup: 0.3, loss: 0.15, antiEntropy: true });
});

test('loss only (7-day expiry): converges after anti-entropy', () => {
  for (let seed = 1; seed <= 3000; seed++) check(seed, { reorder: false, dup: 0, loss: 0.3, antiEntropy: true });
});

test('reordering + duplicates, no loss: list.state(want) on unknown-item heals without a sweep', () => {
  for (let seed = 1; seed <= 3000; seed++) check(seed, { reorder: true, dup: 0.3, loss: 0, antiEntropy: false, healOnUnknown: true });
});
