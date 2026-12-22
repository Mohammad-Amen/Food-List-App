// Runs against the Firestore emulator: npm run test:rules
//
// Design v2: Firestore holds only users, handles, memberships, pushTokens and messages.
// Every rule has its allow cases and at least one attacker deny. The old lists/items
// collections are deny-all.
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';

import * as rut from '@firebase/rules-unit-testing';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';

const OWNER = 'owner';
const RECIPIENT = 'recipient';
const STRANGER = 'stranger';
const now = Date.now();
const DAY = 24 * 60 * 60 * 1000;

// Handles and the Auth emails that src/lib/username.ts handleToEmail gives them
// (literal values, computed with the real handleToEmail).
const NAMES = { [OWNER]: 'owner#0001', [RECIPIENT]: 'recipient#0002', [STRANGER]: 'stranger#0003' };
const EMAILS = {
  [OWNER]: 'u6f776e6572.0001@users.foodlist.app',
  [RECIPIENT]: 'u726563697069656e74.0002@users.foodlist.app',
  [STRANGER]: 'u737472616e676572.0003@users.foodlist.app',
};
const UMMI = 'أمي#4821';
const UMMI_EMAIL = 'ud8a3d985d98a.4821@users.foodlist.app';

// Raw encoding of handleToEmail WITHOUT its normalisation (no trim, no digit conversion):
// what an attacker gets by registering an Auth account for a crafted handle directly.
function rawEmail(handle) {
  const i = handle.lastIndexOf('#');
  const hex = Array.from(new TextEncoder().encode(handle.slice(0, i).toLowerCase()), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  return `u${hex}.${handle.slice(i + 1)}@users.foodlist.app`;
}
// Mirror of emailToHandle (the auth.tsx recovery path).
function emailToHandle(email) {
  const m = /^u([0-9a-f]+)\.(\d{4})@/.exec(email);
  const bytes = new Uint8Array(m[1].match(/../g).map((h) => parseInt(h, 16)));
  return `${new TextDecoder().decode(bytes).trim().replace(/\s+/g, ' ')}#${m[2]}`;
}

const pairId = (a, b) => (a < b ? `${a}_${b}` : `${b}_${a}`);
const PID = pairId(OWNER, RECIPIENT);

// assertFails / assertSucceeds with an optional label, so a failure inside a loop says which case.
const label = (what) => (e) => {
  throw new Error(what ? `${what}: ${e.message}` : e.message);
};
const assertFails = (p, what) => rut.assertFails(p).catch(label(what));
const assertSucceeds = (p, what) => rut.assertSucceeds(p).catch(label(what));
function assert(cond, msg = 'assertion failed') {
  if (!cond) throw new Error(msg);
}

let env;

/** Signed in as uid; token.email defaults to that user's handle email (null → no email claim). */
function db(uid, email = EMAILS[uid]) {
  return env.authenticatedContext(uid, email ? { email } : {}).firestore();
}
const anon = () => env.unauthenticatedContext().firestore();

async function seed(fn) {
  await env.withSecurityRulesDisabled((ctx) => fn(ctx.firestore()));
}
async function seedUsers() {
  await seed(async (fs) => {
    for (const uid of [OWNER, RECIPIENT, STRANGER]) {
      await setDoc(doc(fs, 'users', uid), {
        username: NAMES[uid],
        usernameLower: NAMES[uid],
        displayName: uid,
        createdAt: now,
      });
    }
  });
}
const membershipData = (a, b, status) => ({
  from: a,
  fromName: NAMES[a],
  to: b,
  toName: NAMES[b],
  status,
  createdAt: now,
  acceptedAt: status === 'accepted' ? now : null,
});
async function seedMembership(a, b, status = 'accepted') {
  await seed((fs) => setDoc(doc(fs, 'memberships', pairId(a, b)), membershipData(a, b, status)));
}

before(async () => {
  env = await rut.initializeTestEnvironment({
    projectId: 'demo-foodlist',
    firestore: { rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8') },
  });
});
after(() => env.cleanup());
beforeEach(() => env.clearFirestore());

// ======================================================================
// users/{uid}
// ======================================================================

const profile = (username, extra = {}) => ({
  username,
  usernameLower: username.toLowerCase(),
  displayName: username.slice(0, username.lastIndexOf('#')),
  createdAt: now,
  ...extra,
});

test('users: create own profile bound to the Auth email (Arabic, Latin mixed case, two words)', async () => {
  await assertSucceeds(setDoc(doc(db(OWNER, UMMI_EMAIL), 'users', OWNER), profile(UMMI)));
  // Upper-case letters: the email encodes the lower-cased name.
  await assertSucceeds(setDoc(doc(db(RECIPIENT, 'u616c69.1234@users.foodlist.app'), 'users', RECIPIENT), profile('Ali#1234')));
  await assertSucceeds(
    setDoc(doc(db(STRANGER, 'ud8a3d98520d8b9d984d98a.0007@users.foodlist.app'), 'users', STRANGER), profile('أم علي#0007')),
  );
});

test('users: the auth.tsx recovery path (username rebuilt from the email) is allowed', async () => {
  for (const [uid, email] of [
    [OWNER, UMMI_EMAIL],
    [RECIPIENT, 'u616c69.1234@users.foodlist.app'],
  ]) {
    const username = emailToHandle(email);
    const displayName = username.slice(0, username.lastIndexOf('#'));
    await assertSucceeds(
      setDoc(doc(db(uid, email), 'users', uid), {
        username,
        usernameLower: username.toLowerCase(),
        displayName,
        createdAt: Date.now(),
      }),
    );
  }
});

test('users: attacker cannot claim a handle their Auth email does not encode', async () => {
  // Someone else's handle with the attacker's own email.
  await assertFails(setDoc(doc(db(STRANGER), 'users', STRANGER), profile(UMMI)));
  // Right name, wrong tag / wrong name, right tag.
  await assertFails(setDoc(doc(db(OWNER, 'ud8a3d985d98a.4822@users.foodlist.app'), 'users', OWNER), profile(UMMI)));
  await assertFails(setDoc(doc(db(OWNER, rawEmail('أمى#4821')), 'users', OWNER), profile(UMMI)));
  // No email claim in the token at all.
  await assertFails(setDoc(doc(db(OWNER, null), 'users', OWNER), profile(UMMI)));
  // Upper-case hex is not what handleToEmail produces.
  await assertFails(setDoc(doc(db(OWNER, 'uD8A3D985D98A.4821@users.foodlist.app'), 'users', OWNER), profile(UMMI)));
  // Another domain.
  await assertFails(setDoc(doc(db(OWNER, 'ud8a3d985d98a.4821@evil.example'), 'users', OWNER), profile(UMMI)));
  // Unauthenticated.
  await assertFails(setDoc(doc(anon(), 'users', OWNER), profile(UMMI)));
});

test("users: cannot create someone else's profile doc, even with a valid handle", async () => {
  await assertFails(setDoc(doc(db(OWNER, UMMI_EMAIL), 'users', RECIPIENT), profile(UMMI)));
});

test('users: Arabic-Indic digits in the username are refused (sign-up stores Latin digits)', async () => {
  // The email handleToEmail gives (digits converted) does not rebuild from the raw name ...
  await assertFails(setDoc(doc(db(OWNER, 'ud8a3d985d98a32.4821@users.foodlist.app'), 'users', OWNER), profile('أمي٢#4821')));
  // ... and an attacker who registers the raw-hex email directly is refused too.
  await assertFails(setDoc(doc(db(OWNER, rawEmail('أمي٢#4821')), 'users', OWNER), profile('أمي٢#4821')));
  await assertFails(setDoc(doc(db(OWNER, rawEmail('أمي۴#4821')), 'users', OWNER), profile('أمي۴#4821')));
  // The canonical (Latin digit) form is fine.
  await assertSucceeds(setDoc(doc(db(OWNER, 'ud8a3d985d98a32.4821@users.foodlist.app'), 'users', OWNER), profile('أمي2#4821')));
});

test('users: malformed or spoof-looking handles are refused even with a matching email', async () => {
  for (const bad of [
    'أمي', // no tag (email irrelevant)
    'a#b#1234',
    'أمي#482',
    'أمي#48210',
    ' أمي#4821', // leading space
    'أمي #4821', // trailing space
    'أم  علي#0007', // double space
    'أم\tعلي#0007', // tab
    'أ​مي#4821', // zero-width space
    '‮أمي#4821', // bidi override
    'أمي!#4821', // punctuation validateName refuses
    'أمي#٤٨٢١', // Arabic-Indic tag
  ]) {
    const email = bad.includes('#') ? rawEmail(bad) : UMMI_EMAIL;
    await assertFails(setDoc(doc(db(OWNER, email), 'users', OWNER), profile(bad)), `should refuse ${JSON.stringify(bad)}`);
  }
});

test('users: shape is exact (keys, usernameLower, createdAt)', async () => {
  const d = db(OWNER, UMMI_EMAIL);
  await assertFails(setDoc(doc(d, 'users', OWNER), profile(UMMI, { admin: true })));
  await assertFails(setDoc(doc(d, 'users', OWNER), profile(UMMI, { usernameLower: 'other#4821' })));
  await assertFails(setDoc(doc(d, 'users', OWNER), profile(UMMI, { createdAt: 'now' })));
  await assertFails(setDoc(doc(d, 'users', OWNER), profile(UMMI, { displayName: 'x'.repeat(41) })));
  const { createdAt, ...noCreatedAt } = profile(UMMI);
  await assertFails(setDoc(doc(d, 'users', OWNER), noCreatedAt));
  // Latin capitals must lower-case in usernameLower.
  await assertFails(
    setDoc(doc(db(OWNER, 'u616c69.1234@users.foodlist.app'), 'users', OWNER), profile('Ali#1234', { usernameLower: 'Ali#1234' })),
  );
});

test('users: names with non-ASCII capitals are refused — rules lower() only lower-cases A-Z', async () => {
  // JS 'Émile'.toLowerCase() is 'émile' but rules 'Émile'.lower() stays 'Émile'. The app must
  // not offer such names (or store them lower-cased). Arabic has no case, so it is unaffected.
  await assertFails(setDoc(doc(db(OWNER, rawEmail('Émile#1234')), 'users', OWNER), profile('Émile#1234')));
  await assertSucceeds(setDoc(doc(db(OWNER, rawEmail('émile#1234')), 'users', OWNER), profile('émile#1234')));
});

test('users: get by uid only; no listing, no updates, no deletes', async () => {
  await seedUsers();
  await assertSucceeds(getDoc(doc(db(STRANGER), 'users', OWNER)));
  await assertSucceeds(getDoc(doc(db(STRANGER), 'users', 'missing')));
  await assertFails(getDoc(doc(anon(), 'users', OWNER)));
  const users = collection(db(STRANGER), 'users');
  await assertFails(getDocs(users));
  await assertFails(getDocs(query(users, where('usernameLower', '==', NAMES[OWNER]), limit(1))));
  await assertFails(updateDoc(doc(db(OWNER), 'users', OWNER), { username: 'x#0000' }));
  await assertFails(updateDoc(doc(db(OWNER), 'users', OWNER), { displayName: 'x' }));
  await assertFails(setDoc(doc(db(OWNER), 'users', OWNER), { ...profile(NAMES[OWNER]) })); // overwrite = update
  await assertFails(deleteDoc(doc(db(OWNER), 'users', OWNER)));
});

// ======================================================================
// handles/{usernameLower}
// ======================================================================

test('handles: create your own handle at its lower-cased key', async () => {
  await assertSucceeds(setDoc(doc(db(OWNER, UMMI_EMAIL), 'handles', UMMI), { uid: OWNER, username: UMMI }));
  await assertSucceeds(
    setDoc(doc(db(RECIPIENT, 'u616c69.1234@users.foodlist.app'), 'handles', 'ali#1234'), { uid: RECIPIENT, username: 'Ali#1234' }),
  );
});

test("handles: impersonation — someone else's handle with the attacker's email", async () => {
  await assertFails(setDoc(doc(db(STRANGER), 'handles', UMMI), { uid: STRANGER, username: UMMI }));
  await assertFails(setDoc(doc(db(STRANGER, 'ud8a3d985d98a.4822@users.foodlist.app'), 'handles', UMMI), { uid: STRANGER, username: UMMI }));
  await assertFails(setDoc(doc(db(STRANGER, null), 'handles', UMMI), { uid: STRANGER, username: UMMI }));
});

test("handles: cannot point a handle doc at someone else's uid", async () => {
  await assertFails(setDoc(doc(db(OWNER, UMMI_EMAIL), 'handles', UMMI), { uid: RECIPIENT, username: UMMI }));
});

test('handles: key must be username.lower(); shape is exact', async () => {
  const d = db(RECIPIENT, 'u616c69.1234@users.foodlist.app');
  await assertFails(setDoc(doc(d, 'handles', 'Ali#1234'), { uid: RECIPIENT, username: 'Ali#1234' }));
  await assertFails(setDoc(doc(d, 'handles', 'ali#9999'), { uid: RECIPIENT, username: 'Ali#1234' }));
  await assertFails(setDoc(doc(d, 'handles', 'ali#1234'), { uid: RECIPIENT, username: 'Ali#1234', extra: 1 }));
  await assertFails(setDoc(doc(d, 'handles', 'ali#1234'), { uid: RECIPIENT }));
  await assertFails(setDoc(doc(db(OWNER, rawEmail('أمي٢#4821')), 'handles', 'أمي٢#4821'), { uid: OWNER, username: 'أمي٢#4821' }));
});

test('handles: permanent — no overwrite, update or delete, even by the owner', async () => {
  await seed((fs) => setDoc(doc(fs, 'handles', UMMI), { uid: OWNER, username: UMMI }));
  await assertFails(setDoc(doc(db(OWNER, UMMI_EMAIL), 'handles', UMMI), { uid: OWNER, username: UMMI }));
  await assertFails(updateDoc(doc(db(OWNER, UMMI_EMAIL), 'handles', UMMI), { uid: OWNER }));
  await assertFails(deleteDoc(doc(db(OWNER, UMMI_EMAIL), 'handles', UMMI)));
  // Attacker overwriting an existing handle doc with their own uid.
  await assertFails(setDoc(doc(db(STRANGER), 'handles', UMMI), { uid: STRANGER, username: UMMI }));
});

test('handles: exact-handle get only; no listing', async () => {
  await seed((fs) => setDoc(doc(fs, 'handles', UMMI), { uid: OWNER, username: UMMI }));
  await assertSucceeds(getDoc(doc(db(STRANGER), 'handles', UMMI)));
  await assertSucceeds(getDoc(doc(db(STRANGER), 'handles', 'nobody#0000')));
  await assertFails(getDoc(doc(anon(), 'handles', UMMI)));
  await assertFails(getDocs(collection(db(STRANGER), 'handles')));
  await assertFails(getDocs(query(collection(db(STRANGER), 'handles'), limit(1))));
});

// ======================================================================
// memberships/{pairId}
// ======================================================================

test("memberships: the rules' pairId uses plain code-unit order, like JS '<' (not localeCompare)", async () => {
  // Real uids mix cases: 'B' (0x42) < 'a' (0x61), while localeCompare would put 'aZ' first.
  assert(pairId('aZ', 'Ba') === 'Ba_aZ' && pairId('Ba', 'aZ') === 'Ba_aZ');
  await seed(async (fs) => {
    for (const [uid, username] of [['aZ', 'az#0001'], ['Ba', 'ba#0002']]) {
      await setDoc(doc(fs, 'users', uid), { username, usernameLower: username, displayName: uid, createdAt: now });
    }
  });
  const req = { from: 'aZ', fromName: 'az#0001', to: 'Ba', toName: 'ba#0002', status: 'pending', createdAt: now, acceptedAt: null };
  await assertFails(setDoc(doc(db('aZ'), 'memberships', 'aZ_Ba'), req));
  await assertSucceeds(setDoc(doc(db('aZ'), 'memberships', 'Ba_aZ'), req));
});

test('memberships: both parties can get the doc, even while it does not exist', async () => {
  await assertSucceeds(getDoc(doc(db(OWNER), 'memberships', PID)));
  await assertSucceeds(getDoc(doc(db(RECIPIENT), 'memberships', PID)));
  await seedMembership(OWNER, RECIPIENT, 'pending');
  await assertSucceeds(getDoc(doc(db(OWNER), 'memberships', PID)));
  await assertSucceeds(getDoc(doc(db(RECIPIENT), 'memberships', PID)));
});

test("memberships: a stranger cannot read someone else's membership", async () => {
  await assertFails(getDoc(doc(db(STRANGER), 'memberships', PID)));
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await assertFails(getDoc(doc(db(STRANGER), 'memberships', PID)));
  await assertFails(getDoc(doc(anon(), 'memberships', PID)));
  // A uid that is a prefix/suffix of a party is not a party.
  await assertFails(getDoc(doc(db('own'), 'memberships', PID)));
});

test('memberships: list only your own via from/to queries', async () => {
  await seedMembership(OWNER, RECIPIENT, 'pending');
  const ms = (uid) => collection(db(uid), 'memberships');
  await assertSucceeds(getDocs(query(ms(OWNER), where('from', '==', OWNER))));
  await assertSucceeds(getDocs(query(ms(RECIPIENT), where('to', '==', RECIPIENT))));
  await assertSucceeds(getDocs(query(ms(RECIPIENT), where('from', '==', RECIPIENT))));
  await assertFails(getDocs(ms(OWNER)));
  await assertFails(getDocs(query(ms(STRANGER), where('from', '==', OWNER))));
  await assertFails(getDocs(query(ms(STRANGER), where('to', '==', RECIPIENT))));
  await assertFails(getDocs(query(ms(STRANGER), where('status', '==', 'accepted'))));
});

const request = (extra = {}) => ({ ...membershipData(OWNER, RECIPIENT, 'pending'), ...extra });

test('memberships: request with names bound to both users docs', async () => {
  await seedUsers();
  await assertSucceeds(setDoc(doc(db(OWNER), 'memberships', PID), request()));
});

test('memberships: forged or malformed requests are refused', async () => {
  await seedUsers();
  const d = db(OWNER);
  const m = (id = PID) => doc(d, 'memberships', id);
  await assertFails(setDoc(m(`${RECIPIENT}_${OWNER}`), request())); // wrong pid order
  await assertFails(setDoc(m('x'), request()));
  await assertFails(setDoc(m(), request({ fromName: 'أمي#4821' }))); // forged own name
  await assertFails(setDoc(m(), request({ toName: 'stranger#0003' }))); // forged target name
  await assertFails(setDoc(m(), request({ status: 'accepted' }))); // self-accepting on create
  await assertFails(setDoc(m(), request({ status: 'accepted', acceptedAt: now })));
  await assertFails(setDoc(m(), request({ acceptedAt: now })));
  await assertFails(setDoc(m(), request({ createdAt: 'now' })));
  await assertFails(setDoc(m(), request({ extra: true })));
  const { acceptedAt, ...noAcceptedAt } = request();
  await assertFails(setDoc(m(), noAcceptedAt));
  // To yourself.
  await assertFails(setDoc(m(`${OWNER}_${OWNER}`), request({ to: OWNER, toName: NAMES[OWNER] })));
  // To someone with no users doc.
  await assertFails(setDoc(m(pairId(OWNER, 'ghost')), request({ to: 'ghost', toName: 'ghost#0000' })));
  // A 'to' that would make the pid ambiguous (a_b_owner splits into 3 parts), even if such a users doc existed.
  await seed((fs) => setDoc(doc(fs, 'users', 'a_b'), { username: 'ab#0000', usernameLower: 'ab#0000', displayName: 'ab', createdAt: now }));
  await assertFails(setDoc(m(pairId(OWNER, 'a_b')), request({ to: 'a_b', toName: 'ab#0000' })));
  // Writing a request on someone else's behalf.
  await assertFails(setDoc(doc(db(RECIPIENT), 'memberships', PID), request()));
  await assertFails(setDoc(doc(db(STRANGER), 'memberships', PID), request()));
  // A stranger's own pair doc that claims to come from OWNER.
  await assertFails(
    setDoc(doc(db(STRANGER), 'memberships', pairId(STRANGER, RECIPIENT)), request({ from: OWNER, fromName: NAMES[STRANGER] })),
  );
  await assertFails(
    setDoc(doc(db(STRANGER), 'memberships', pairId(STRANGER, RECIPIENT)), request({ from: RECIPIENT, to: RECIPIENT, fromName: NAMES[STRANGER] })),
  );
  // Same shape with from: STRANGER is fine (control for the two cases above).
  await assertSucceeds(
    setDoc(doc(db(STRANGER), 'memberships', pairId(STRANGER, RECIPIENT)), request({ from: STRANGER, fromName: NAMES[STRANGER] })),
  );
});

test('memberships: requester without a users doc cannot send a request', async () => {
  await seedUsers();
  await assertFails(
    setDoc(doc(db('nobody'), 'memberships', pairId('nobody', RECIPIENT)), {
      ...request(),
      from: 'nobody',
      fromName: 'nobody#0000',
    }),
  );
});

test('memberships: only the target accepts a pending request', async () => {
  await seedUsers();
  await seedMembership(OWNER, RECIPIENT, 'pending');
  await assertSucceeds(updateDoc(doc(db(RECIPIENT), 'memberships', PID), { status: 'accepted', acceptedAt: now }));
});

test('memberships: self-accepting and accepting on the other side’s behalf are refused', async () => {
  await seedUsers();
  await seedMembership(OWNER, RECIPIENT, 'pending');
  const accept = { status: 'accepted', acceptedAt: now };
  await assertFails(updateDoc(doc(db(OWNER), 'memberships', PID), accept)); // requester accepts own request
  await assertFails(updateDoc(doc(db(STRANGER), 'memberships', PID), accept)); // a third party
  await assertFails(updateDoc(doc(db(RECIPIENT), 'memberships', PID), { ...accept, toName: 'x#0000' }));
  await assertFails(updateDoc(doc(db(RECIPIENT), 'memberships', PID), { ...accept, from: STRANGER }));
  await assertFails(updateDoc(doc(db(RECIPIENT), 'memberships', PID), { status: 'accepted', acceptedAt: null }));
  await assertFails(updateDoc(doc(db(RECIPIENT), 'memberships', PID), { status: 'blocked', acceptedAt: now }));
  // The target re-creating the doc with themselves as requester (setDoc over it = update).
  await assertFails(setDoc(doc(db(RECIPIENT), 'memberships', PID), membershipData(RECIPIENT, OWNER, 'pending')));
});

test('memberships: an accepted membership cannot be changed again', async () => {
  await seedUsers();
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await assertFails(updateDoc(doc(db(RECIPIENT), 'memberships', PID), { status: 'pending', acceptedAt: null }));
  await assertFails(updateDoc(doc(db(RECIPIENT), 'memberships', PID), { acceptedAt: now + 1 }));
  await assertFails(setDoc(doc(db(OWNER), 'memberships', PID), request()));
});

test('memberships: either party deletes (decline / cancel / remove), any status, even when missing', async () => {
  await seedMembership(OWNER, RECIPIENT, 'pending');
  await assertSucceeds(deleteDoc(doc(db(RECIPIENT), 'memberships', PID))); // decline
  await seedMembership(OWNER, RECIPIENT, 'pending');
  await assertSucceeds(deleteDoc(doc(db(OWNER), 'memberships', PID))); // cancel
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await assertSucceeds(deleteDoc(doc(db(RECIPIENT), 'memberships', PID))); // remove
  await assertSucceeds(deleteDoc(doc(db(OWNER), 'memberships', PID))); // already gone: no-op
});

test("memberships: a stranger cannot delete someone else's membership", async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await assertFails(deleteDoc(doc(db(STRANGER), 'memberships', PID)));
  await assertFails(deleteDoc(doc(anon(), 'memberships', PID)));
});

// ======================================================================
// pushTokens/{uid}/devices/{deviceId}
// ======================================================================

const TOKEN = 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]';
const device = (extra = {}) => ({ token: TOKEN, updatedAt: now, ...extra });
const dev = (d, uid, id = 'dev1') => doc(d, 'pushTokens', uid, 'devices', id);

async function seedDevice(uid = RECIPIENT, id = 'dev1') {
  await seed((fs) => setDoc(dev(fs, uid, id), device()));
}

test('pushTokens: owner creates, updates and deletes their device tokens', async () => {
  await assertSucceeds(setDoc(dev(db(RECIPIENT), RECIPIENT), device()));
  await assertSucceeds(setDoc(dev(db(RECIPIENT), RECIPIENT, 'dev-2_B'), device({ token: 'ExpoPushToken[abc-DEF_123]' })));
  await assertSucceeds(updateDoc(dev(db(RECIPIENT), RECIPIENT), { token: 'ExponentPushToken[yyyy]', updatedAt: now + 1 }));
  await assertSucceeds(deleteDoc(dev(db(RECIPIENT), RECIPIENT)));
});

test('pushTokens: invalid tokens, ids and shapes are refused', async () => {
  const d = db(RECIPIENT);
  for (const token of ['', 'abc', 'ExponentPushToken[]', 'ExponentPushToken[a]x', 'xExpoPushToken[a]', `ExponentPushToken[${'a'.repeat(200)}]`, 42]) {
    await assertFails(setDoc(dev(d, RECIPIENT), device({ token })), `should refuse ${JSON.stringify(token)}`);
  }
  await assertFails(setDoc(dev(d, RECIPIENT), device({ extra: 1 })));
  await assertFails(setDoc(dev(d, RECIPIENT), device({ updatedAt: 'now' })));
  await assertFails(setDoc(dev(d, RECIPIENT), { token: TOKEN }));
  await assertFails(setDoc(dev(d, RECIPIENT, 'bad id!'), device()));
  await assertFails(setDoc(dev(d, RECIPIENT, 'x'.repeat(65)), device()));
});

test("pushTokens: nobody writes or deletes someone else's tokens", async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await seedDevice(RECIPIENT);
  await assertFails(setDoc(dev(db(OWNER), RECIPIENT, 'dev9'), device())); // even an accepted member
  await assertFails(updateDoc(dev(db(OWNER), RECIPIENT), { token: 'ExponentPushToken[evil]' }));
  await assertFails(deleteDoc(dev(db(OWNER), RECIPIENT)));
  await assertFails(setDoc(dev(db(STRANGER), RECIPIENT, 'dev9'), device()));
  await assertFails(deleteDoc(dev(db(STRANGER), RECIPIENT)));
  await assertFails(setDoc(dev(anon(), RECIPIENT, 'dev9'), device()));
  // The parent doc is not writable at all.
  await assertFails(setDoc(doc(db(RECIPIENT), 'pushTokens', RECIPIENT), { tokens: [TOKEN], updatedAt: now }));
});

test('pushTokens: owner and accepted members get and list', async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await seedDevice(RECIPIENT);
  await assertSucceeds(getDoc(dev(db(RECIPIENT), RECIPIENT)));
  await assertSucceeds(getDocs(collection(db(RECIPIENT), 'pushTokens', RECIPIENT, 'devices')));
  await assertSucceeds(getDoc(dev(db(OWNER), RECIPIENT)));
  await assertSucceeds(getDocs(collection(db(OWNER), 'pushTokens', RECIPIENT, 'devices')));
  // The member relation works in both directions.
  await seedDevice(OWNER);
  await assertSucceeds(getDocs(collection(db(RECIPIENT), 'pushTokens', OWNER, 'devices')));
});

test("pushTokens: strangers, pending requesters and removed members cannot read a token", async () => {
  await seedDevice(RECIPIENT);
  async function cannotRead(uid, what) {
    await assertFails(getDoc(dev(db(uid), RECIPIENT)), `get: ${what}`);
    await assertFails(getDocs(collection(db(uid), 'pushTokens', RECIPIENT, 'devices')), `list: ${what}`);
  }
  await cannotRead(STRANGER, 'stranger');
  await seedMembership(OWNER, RECIPIENT, 'pending');
  await cannotRead(OWNER, 'requester of a pending request');
  await seedMembership(RECIPIENT, OWNER, 'pending');
  await cannotRead(OWNER, 'target of a pending request');
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await assertSucceeds(getDoc(dev(db(OWNER), RECIPIENT)));
  await seed((fs) => deleteDoc(doc(fs, 'memberships', PID)));
  await cannotRead(OWNER, 'removed member');
  await assertFails(getDoc(dev(anon(), RECIPIENT)));
  await assertFails(getDoc(doc(db(RECIPIENT), 'pushTokens', RECIPIENT)));
});

// ======================================================================
// messages/{msgId}
// ======================================================================

const TYPES = ['list.send', 'list.rename', 'list.seen', 'item.add', 'item.edit', 'item.del', 'item.tick', 'item.notFound'];
const item = (i) => ({ id: `i${i}`, name: 'خبز', quantity: 1, unit: '', note: '', category: 'bakery' });
const items = (n) => Array.from({ length: n }, (_, i) => item(i));
const opFor = (type) =>
  ({
    'list.send': { list: { id: 'L1', title: 'أغراض', createdAt: now, sentAt: now }, items: items(2) },
    'list.rename': { title: 'جديد', at: now },
    'list.seen': { seenAt: now, items: items(2) },
    'item.add': { item: item(9) },
    'item.edit': { itemId: 'i1', name: 'لبن', quantity: 2, unit: '', note: '', category: 'dairy' },
    'item.del': { itemId: 'i1' },
    'item.tick': { itemId: 'i1', checked: true },
    'item.notFound': { itemId: 'i1', notFound: true },
  })[type];
const message = (extra = {}) => ({
  from: OWNER,
  to: RECIPIENT,
  type: 'list.send',
  listId: 'L1',
  op: opFor('list.send'),
  createdAt: serverTimestamp(),
  ...extra,
});
const msg = (d, id = 'm1') => doc(d, 'messages', id);
async function seedMessage(id, extra = {}) {
  await seed((fs) =>
    setDoc(doc(fs, 'messages', id), { ...message(), createdAt: Timestamp.fromMillis(Date.now()), ...extra }),
  );
}
const daysAgo = (n) => Timestamp.fromMillis(Date.now() - n * DAY);

test('messages: every op type can be sent to an accepted member, in both directions', async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  for (const type of TYPES) {
    await assertSucceeds(setDoc(msg(db(OWNER), `o-${type}`), message({ type, op: opFor(type) })), type);
    await assertSucceeds(
      setDoc(msg(db(RECIPIENT), `r-${type}`), message({ from: RECIPIENT, to: OWNER, type, op: opFor(type) })),
      type,
    );
  }
});

test('messages: list.send with 300 items is the limit', async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  const op = { ...opFor('list.send'), items: items(300) };
  await assertSucceeds(setDoc(msg(db(OWNER)), message({ op })));
  await assertSucceeds(setDoc(msg(db(OWNER), 'm-empty'), message({ op: { ...op, items: [] } })));
  await assertFails(setDoc(msg(db(OWNER), 'm2'), message({ op: { ...op, items: items(301) } })));
  await assertFails(setDoc(msg(db(OWNER), 'm3'), message({ type: 'list.seen', op: { seenAt: now, items: items(301) } })));
});

test('messages: cannot message a stranger, a pending member, or a removed member', async () => {
  await seedUsers();
  await assertFails(setDoc(msg(db(OWNER)), message())); // no membership
  await assertFails(setDoc(msg(db(OWNER)), message({ to: STRANGER })));
  await seedMembership(OWNER, RECIPIENT, 'pending');
  await assertFails(setDoc(msg(db(OWNER)), message())); // requester → pending target
  await assertFails(setDoc(msg(db(RECIPIENT)), message({ from: RECIPIENT, to: OWNER }))); // target → requester
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await assertSucceeds(setDoc(msg(db(OWNER)), message()));
  await seed((fs) => deleteDoc(doc(fs, 'memberships', PID)));
  await assertFails(setDoc(msg(db(OWNER), 'm2'), message())); // removed
  await assertFails(setDoc(msg(anon(), 'm3'), message()));
});

test("messages: cannot forge 'from' or write to yourself", async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await seedMembership(OWNER, STRANGER, 'accepted');
  // STRANGER is a member of OWNER, not of RECIPIENT; pretending to be OWNER does not help.
  await assertFails(setDoc(msg(db(STRANGER)), message({ from: OWNER, to: RECIPIENT })));
  await assertFails(setDoc(msg(db(STRANGER)), message({ from: RECIPIENT, to: OWNER })));
  // A member forging the other side as sender.
  await assertFails(setDoc(msg(db(OWNER)), message({ from: RECIPIENT, to: OWNER })));
  await assertFails(setDoc(msg(db(OWNER)), message({ from: OWNER, to: OWNER })));
});

test('messages: createdAt must be the server time', async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await assertFails(setDoc(msg(db(OWNER)), message({ createdAt: daysAgo(8) }))); // pre-expired
  await assertFails(setDoc(msg(db(OWNER)), message({ createdAt: Timestamp.fromMillis(Date.now() + DAY) })));
  await assertFails(setDoc(msg(db(OWNER)), message({ createdAt: Timestamp.now() }))); // client clock
  await assertFails(setDoc(msg(db(OWNER)), message({ createdAt: Date.now() })));
  await assertSucceeds(setDoc(msg(db(OWNER)), message({ createdAt: serverTimestamp() })));
});

test('messages: type, listId, op and keys are validated', async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  const bad = [
    { type: 'list.delete' },
    { type: 'membership.accept', op: {} },
    { type: 42 },
    { listId: '' },
    { listId: 'x'.repeat(41) },
    { listId: 7 },
    { op: 'items' },
    { op: [1, 2] },
    { type: 'item.del', op: [1, 2] },
    { type: 'item.del', op: 'x' },
    { type: 'item.del', op: null },
    { op: { list: { id: 'L1' } } }, // list.send without items
    { op: { list: { id: 'L1' }, items: 'all' } }, // items not a list
    { type: 'item.add', op: { item: item(1), items: 'x' } },
    { extra: true },
  ];
  for (const [i, extra] of bad.entries()) {
    await assertFails(setDoc(msg(db(OWNER), `b${i}`), message(extra)), JSON.stringify(extra));
  }
  const { listId, ...noListId } = message();
  await assertFails(setDoc(msg(db(OWNER), 'b-nolist'), noListId));
  // The 40-character boundary is allowed.
  await assertSucceeds(setDoc(msg(db(OWNER), 'ok40'), message({ listId: 'x'.repeat(40) })));
});

test('messages: immutable — nobody updates a message', async () => {
  await seedMembership(OWNER, RECIPIENT, 'accepted');
  await seedMessage('m1');
  await assertFails(updateDoc(msg(db(OWNER)), { listId: 'L2' }));
  await assertFails(updateDoc(msg(db(RECIPIENT)), { op: {} }));
  await assertFails(updateDoc(msg(db(OWNER)), { createdAt: serverTimestamp() })); // refresh the expiry
  await assertFails(setDoc(msg(db(OWNER)), message())); // re-send over an existing id = update
});

test('messages: sender and receiver get; a stranger cannot; a missing id reads as missing', async () => {
  await seedMessage('m1');
  await assertSucceeds(getDoc(msg(db(RECIPIENT))));
  await assertSucceeds(getDoc(msg(db(OWNER))));
  await assertFails(getDoc(msg(db(STRANGER))));
  await assertFails(getDoc(msg(anon())));
  const missing = await assertSucceeds(getDoc(msg(db(OWNER), 'never-written')));
  assert(!missing.exists());
});

test('messages: inbox (to == me) and sweep (from == me) queries; nothing else', async () => {
  await seedMessage('m1');
  const ms = (uid) => collection(db(uid), 'messages');
  await assertSucceeds(getDocs(query(ms(RECIPIENT), where('to', '==', RECIPIENT))));
  await assertSucceeds(getDocs(query(ms(OWNER), where('from', '==', OWNER))));
  await assertFails(getDocs(ms(RECIPIENT)));
  await assertFails(getDocs(query(ms(STRANGER), where('to', '==', RECIPIENT))));
  await assertFails(getDocs(query(ms(STRANGER), where('from', '==', OWNER))));
  await assertFails(getDocs(query(ms(STRANGER), where('listId', '==', 'L1'))));
});

test('messages: the receiver deletes at any time (delivery)', async () => {
  await seedMessage('m1');
  await assertSucceeds(deleteDoc(msg(db(RECIPIENT))));
  await assertSucceeds(deleteDoc(msg(db(RECIPIENT)))); // already gone: no-op
});

test('messages: the sender deletes only after 7 days (expiry sweep)', async () => {
  await seedMessage('fresh');
  await seedMessage('six', { createdAt: daysAgo(6) });
  await seedMessage('almost', { createdAt: Timestamp.fromMillis(Date.now() - 7 * DAY + 60_000) });
  await seedMessage('eight', { createdAt: daysAgo(8) });
  await assertFails(deleteDoc(msg(db(OWNER), 'fresh')));
  await assertFails(deleteDoc(msg(db(OWNER), 'six')));
  await assertFails(deleteDoc(msg(db(OWNER), 'almost')));
  await assertSucceeds(deleteDoc(msg(db(OWNER), 'eight')));
});

test("messages: nobody deletes someone else's message, expired or not", async () => {
  await seedMessage('fresh');
  await seedMessage('old', { createdAt: daysAgo(30) });
  for (const id of ['fresh', 'old']) {
    await assertFails(deleteDoc(msg(db(STRANGER), id)));
    await assertFails(deleteDoc(msg(anon(), id)));
  }
});

// ======================================================================
// Everything else, including the abandoned v1 lists / items
// ======================================================================

test('v1 lists and items are deny-all, even for their old participants', async () => {
  await seed(async (fs) => {
    await setDoc(doc(fs, 'lists/L'), { title: 'أغراض', ownerId: OWNER, recipientId: RECIPIENT, status: 'sent' });
    await setDoc(doc(fs, 'lists/L/items/I'), { name: 'خبز', addedBy: OWNER, checked: false, checkedBy: null });
  });
  for (const uid of [OWNER, RECIPIENT]) {
    const d = db(uid);
    await assertFails(getDoc(doc(d, 'lists/L')));
    await assertFails(getDocs(query(collection(d, 'lists'), where('ownerId', '==', uid))));
    await assertFails(getDoc(doc(d, 'lists/L/items/I')));
    await assertFails(getDocs(collection(d, 'lists/L/items')));
    await assertFails(updateDoc(doc(d, 'lists/L/items/I'), { checked: true, checkedBy: uid }));
    await assertFails(deleteDoc(doc(d, 'lists/L')));
  }
  await assertFails(setDoc(doc(db(OWNER), 'lists/N'), { title: 'x', ownerId: OWNER, status: 'draft' }));
  await assertFails(setDoc(doc(db(OWNER), 'lists/N/items/I'), { name: 'x' }));
});

test('unknown collections are denied', async () => {
  await assertFails(getDoc(doc(db(OWNER), 'admin/config')));
  await assertFails(setDoc(doc(db(OWNER), 'misc/x'), { a: 1 }));
  await assertFails(getDocs(collection(db(OWNER), 'misc')));
});
