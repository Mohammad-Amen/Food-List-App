/// <reference types="node" />
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyOp, effectiveNotFound, hlcObserve, listKey, makeSeenOp, makeSendOp, makeStateOp, MAX_FUTURE_MS, parseOp,
} from '../src/lib/sync/applyOp.ts';
import type { ApplyCtx, ApplyResult, Content, ListDoc, Op } from '../src/lib/sync/applyOp.ts';

const O = 'ownerUid1', R = 'recipUid2', M = 'malicUid3', A = 'aliceUid4';
const names = new Map([[O, 'o#0001'], [R, 'r#0002'], [M, 'm#0003'], [A, 'a#0004']]);
const T = Date.UTC(2026, 9, 1);
const C = (name: string, note = ''): Content => ({ name, quantity: 1, unit: '', note, category: 'other' });

const loc = (me: string, to: string): ApplyCtx => ({ me, from: me, to, serverAt: null, names });
const rem = (from: string, to: string, serverAt = T + 10 * 60_000): ApplyCtx => ({ me: to, from, to, serverAt, names });
function ok(r: ApplyResult): ListDoc {
  if (r.kind !== 'applied') throw new Error(JSON.stringify(r));
  return r.doc;
}
const wire = (op: Op) => parseOp(JSON.parse(JSON.stringify(op)))!;
const view = (d: ListDoc) => ({
  status: d.list.status, title: d.list.title,
  items: [...d.items.values()].filter((i) => !i.deleted).map((i) => [i.id, i.content.name, i.tick.checked, effectiveNotFound(i)]),
});

/** O drafts list L with items x,y, sends to R; returns both copies. */
function sent(owner = O, recip = R, id = 'L') {
  let o: ListDoc = {
    list: { id, ownerId: owner, ownerName: names.get(owner)!, recipientId: null, recipientName: null, status: 'draft',
      title: 'groceries', titleAt: { at: T, by: owner }, createdAt: T, sentAt: null, seenAt: null },
    items: new Map(),
  };
  o = ok(applyOp(o, { type: 'item.add', listId: id, owner, at: T + 1, itemId: 'x', createdAt: T + 1, content: C('milk') }, loc(owner, owner)));
  o = ok(applyOp(o, { type: 'item.add', listId: id, owner, at: T + 2, itemId: 'y', createdAt: T + 2, content: C('bread') }, loc(owner, owner)));
  const send = makeSendOp(o, T + 3);
  o = ok(applyOp(o, send, loc(owner, recip)));
  const r = ok(applyOp(null, wire(send), rem(owner, recip)));
  return { o, r };
}

test('rename racing seen: O renames after R (unknowingly) marked seen → both end with R\'s title', () => {
  let { o, r } = sent();
  const seen = makeSeenOp(r, T + 100);
  r = ok(applyOp(r, seen, loc(R, O)));
  const rename: Op = { type: 'list.rename', listId: 'L', owner: O, at: T + 105, title: 'party' };
  o = ok(applyOp(o, rename, loc(O, R)));
  assert.equal(applyOp(r, wire(rename), rem(O, R)).kind, 'rejected');      // R is seen: rename refused
  o = ok(applyOp(o, wire(seen), rem(R, O)));                                 // snapshot carries the title register
  assert.deepEqual(view(o), view(r));
  assert.equal(o.list.title, 'groceries');
});

test('delete racing seen: O deletes y after R snapshotted it → O must UN-delete y to converge', () => {
  let { o, r } = sent();
  const seen = makeSeenOp(r, T + 100);
  r = ok(applyOp(r, seen, loc(R, O)));
  const del: Op = { type: 'item.del', listId: 'L', owner: O, at: T + 105, itemId: 'y' };
  o = ok(applyOp(o, del, loc(O, R)));
  assert.equal(applyOp(r, wire(del), rem(O, R)).kind, 'rejected');
  o = ok(applyOp(o, wire(seen), rem(R, O)));
  assert.deepEqual(view(o), view(r));
  assert.equal(o.items.get('y')!.deleted, false);
});

test('add racing seen: O\'s item added after R\'s seen is dropped on both', () => {
  let { o, r } = sent();
  const seen = makeSeenOp(r, T + 100);
  r = ok(applyOp(r, seen, loc(R, O)));
  const add: Op = { type: 'item.add', listId: 'L', owner: O, at: T + 105, itemId: 'z', createdAt: T + 105, content: C('tea') };
  o = ok(applyOp(o, add, loc(O, R)));
  const tick: Op = { type: 'item.tick', listId: 'L', owner: O, at: T + 106, itemId: 'z', checked: true };
  o = ok(applyOp(o, tick, loc(O, R)));
  assert.equal(applyOp(r, wire(add), rem(O, R)).kind, 'rejected');
  assert.equal(applyOp(r, wire(tick), rem(O, R)).kind, 'rejected');          // unknown item on R
  o = ok(applyOp(o, wire(seen), rem(R, O)));
  assert.deepEqual(view(o), view(r));
});

test('owner "replaces" a not-found item while R re-marks it: decided by stamps, not by local state', () => {
  let { o, r } = sent();
  const nf1: Op = { type: 'item.notFound', listId: 'L', owner: O, at: T + 10, itemId: 'x', notFound: true };
  r = ok(applyOp(r, nf1, loc(R, O))); o = ok(applyOp(o, wire(nf1), rem(R, O)));
  // concurrently: O replaces x (sees nf) at 20; R un-marks then re-marks at 21/22 without seeing O's edit
  const edit: Op = { type: 'item.edit', listId: 'L', owner: O, at: T + 20, itemId: 'x', content: C('laban'), replaces: true };
  const un: Op = { type: 'item.notFound', listId: 'L', owner: O, at: T + 21, itemId: 'x', notFound: false };
  const re: Op = { type: 'item.notFound', listId: 'L', owner: O, at: T + 22, itemId: 'x', notFound: true };
  o = ok(applyOp(o, edit, loc(O, R)));
  r = ok(applyOp(r, un, loc(R, O))); r = ok(applyOp(r, re, loc(R, O)));
  r = ok(applyOp(r, wire(edit), rem(O, R)));
  for (const op of [un, re]) o = ok(applyOp(o, wire(op), rem(R, O)));
  assert.deepEqual(view(o), view(r));
  assert.equal(effectiveNotFound(o.items.get('x')!), true);                  // R's mark at 22 is newer than the replacement at 20
});

test('equal stamps (two devices of one uid, or a forged tie): same winner in either order', () => {
  const { o } = sent();
  const a: Op = { type: 'item.edit', listId: 'L', owner: O, at: T + 50, itemId: 'x', content: C('aaa'), replaces: false };
  const b: Op = { type: 'item.edit', listId: 'L', owner: O, at: T + 50, itemId: 'x', content: C('bbb'), replaces: false };
  const ab = ok(applyOp(ok(applyOp(o, a, loc(O, R))), b, loc(O, R)));
  const ba = applyOp(ok(applyOp(o, b, loc(O, R))), a, loc(O, R));
  assert.equal(ba.kind, 'noop');
  assert.equal(ab.items.get('x')!.content.name, 'bbb');
});

test('re-delivered list.send after local edits is a no-op (no reset, no resurrection)', () => {
  let { o, r } = sent();
  const send = makeSendOp({ ...o, list: { ...o.list, status: 'draft' } }, o.list.sentAt!);
  const del: Op = { type: 'item.del', listId: 'L', owner: O, at: T + 20, itemId: 'x' };
  r = ok(applyOp(r, del, loc(R, O)));
  assert.equal(applyOp(r, wire(send), rem(O, R, T + 40 * 86_400_000)).kind, 'noop');
  const dupAdd: Op = { type: 'item.add', listId: 'L', owner: O, at: T + 1, itemId: 'x', createdAt: T + 1, content: C('milk') };
  assert.equal(applyOp(r, wire(dupAdd), rem(O, R)).kind, 'noop');            // tombstone kept forever ⇒ add cannot resurrect
});

test('item ops that arrive before list.send are deferred, then apply', () => {
  const { o } = sent();
  const add: Op = { type: 'item.add', listId: 'L', owner: O, at: T + 20, itemId: 'z', createdAt: T + 20, content: C('tea') };
  assert.equal(applyOp(null, wire(add), rem(O, R)).kind, 'defer');
  const send = makeSendOp({ ...o, list: { ...o.list, status: 'draft' } }, o.list.sentAt!);
  const r = ok(applyOp(ok(applyOp(null, wire(send), rem(O, R))), wire(add), rem(O, R)));
  assert.equal(r.items.get('z')!.content.name, 'tea');
});

test('malicious member M cannot touch a list M is not in, even with a known item id', () => {
  const ar = sent(A, R, 'LA').r;                       // R's copy of Alice's list (key A/LA)
  const mr = sent(M, R, 'LM').r;                       // R's copy of M's list (key M/LM)
  // 1. op that names Alice as owner → refused before any lookup
  const edit: Op = { type: 'item.edit', listId: 'LA', owner: A, at: T + 20, itemId: 'x', content: C('pwned'), replaces: false };
  const r1 = applyOp(ar, wire(edit), rem(M, R));
  assert.equal(r1.kind === 'rejected' && r1.reason, 'owner-not-a-party');
  // 2. op on M's own list but with Alice's item id: the caller looks up by listKey(M,'LM'), so Alice's row is never addressed
  const edit2: Op = { ...edit, listId: 'LM', owner: M, itemId: 'zz' };
  assert.equal(applyOp(mr, wire(edit2), rem(M, R)).kind, 'rejected');
  assert.notEqual(listKey(M, 'LA'), listKey(A, 'LA'));                       // id squatting cannot collide across owners
  // 3. list.send re-using Alice's list id creates M/LA, never touches A/LA
  const squat = makeSendOp({ ...ar, list: { ...ar.list, ownerId: M, status: 'draft' } }, T + 30);
  assert.equal(applyOp(null, wire(squat), rem(M, R)).kind, 'rejected');     // items claim addedBy A → 'send-item'
});

test('far-future stamp (HLC poisoning) is refused and does not move the clock', () => {
  const { r } = sent();
  const serverAt = T + 60_000;
  const tick: Op = { type: 'item.tick', listId: 'L', owner: O, at: serverAt + MAX_FUTURE_MS + 1, itemId: 'x', checked: true };
  const res = applyOp(r, wire(tick), rem(O, R, serverAt));
  assert.equal(res.kind === 'rejected' && res.reason, 'clock');
  const huge = { ...tick, at: Number.MAX_SAFE_INTEGER };
  assert.equal(applyOp(r, wire(huge), rem(O, R, serverAt)).kind, 'rejected');
  assert.equal(hlcObserve(T, { ...tick, at: T + 5 }), T + 5);
});

test('parseOp rejects malformed / hostile payloads', () => {
  const base = { type: 'item.add', listId: 'L', owner: O, at: T, itemId: 'x', createdAt: T };
  for (const content of [
    { ...C('a'), quantity: Number.NaN }, { ...C('a'), quantity: -1 }, { ...C('a'), category: 'weapons' },
    { ...C('a'), name: '   ' }, { ...C('a'), name: 'x'.repeat(61) }, null, 'milk',
  ]) assert.equal(parseOp({ ...base, content }), null);
  assert.equal(parseOp({ ...base, itemId: '../x', content: C('a') }), null);
  assert.equal(parseOp({ ...base, at: 1.5, content: C('a') }), null);
  const p = parseOp(JSON.parse(`{"type":"item.add","listId":"L","owner":"${O}","at":${T},"itemId":"x","createdAt":${T},"content":{"name":"a","quantity":1,"unit":"","note":"","category":"other","__proto__":{"polluted":1}}}`));
  assert.deepEqual(Object.keys((p as Extract<Op, { type: 'item.add' }>).content).sort(), ['category', 'name', 'note', 'quantity', 'unit']);
});

test('only the recipient decides seen: owner-claimed seen in list.state is ignored unless restoring', () => {
  const { o, r } = sent();
  const fake = makeStateOp({ ...o, list: { ...o.list, status: 'seen', seenAt: T + 5 } }, T + 6, false);
  const res = applyOp(r, wire(fake), rem(O, R));
  assert.ok(res.kind === 'noop' || (res.kind === 'applied' && res.doc.list.status === 'sent'));
  const restored = applyOp(r, wire(fake), { ...rem(O, R), restoring: true });
  assert.equal(ok(restored).list.status, 'seen');
});

test('restore: a phone that lost its DB gets the list back from the peer\'s list.state', () => {
  const { r } = sent();
  const st = makeStateOp(r, T + 50, false);
  assert.equal(applyOp(null, wire(st), rem(R, O)).kind, 'noop');            // O not restoring: unsolicited "your list" ignored
  const o2 = ok(applyOp(null, wire(st), { ...rem(R, O), restoring: true }));
  assert.deepEqual(view(o2), view(r));
  assert.equal(o2.list.ownerId, O);
});
