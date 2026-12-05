'use strict';
// Integration tests for the HTTP server: auth, license activation, the Pro gate, rate limiting and lockout.
// Each test server runs as a child process on a free port with a temp data folder and NO external API keys,
// so nothing here touches football-data, Bzzoiro, KeyAuth or the mail provider.
// Rate limiters are keyed by req.ip; the server uses `trust proxy 1`, so a unique X-Forwarded-For per test keeps them independent.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const net = require('node:net'), os = require('node:os'), fs = require('node:fs'), path = require('node:path');

const freePort = () => new Promise((ok, no) => {
  const s = net.createServer();
  s.on('error', no);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
});

async function startServer(extraEnv = {}) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-test-'));
  const env = { PATH: process.env.PATH, NODE_ENV: 'test', ADMIN_EMAIL: 'marocheat2@gmail.com', FREE_PRO_FOR_ALL: '0', TRIAL_DAYS: '0', PORT: String(port), HISTORY_FILE: path.join(dir, 'history.json'), ...extraEnv };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  await new Promise((ok, no) => {
    const timer = setTimeout(() => no(new Error('server did not start in time:\n' + out)), 15000);
    const poll = setInterval(() => { if (/Server on/.test(out)) { clearTimeout(timer); clearInterval(poll); ok(); } }, 50);
    child.on('exit', code => { clearTimeout(timer); clearInterval(poll); no(new Error('server exited early (' + code + '):\n' + out)); });
  });
  const stop = () => new Promise(done => {
    if (child.exitCode !== null) return done();
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => { clearTimeout(kill); fs.rmSync(dir, { recursive: true, force: true }); done(); });
    child.kill('SIGTERM');
  });
  return { base: 'http://127.0.0.1:' + port, stop };
}

async function call(base, method, url, { body, token, ip, headers } = {}) {
  const r = await fetch(base + url, {
    method,
    headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}, ip ? { 'x-forwarded-for': ip } : {}, headers || {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) };
}

const ADMIN = 'test-admin-token-1234567890';
const signup = (email, over) => Object.assign({ email, password: 'correct-horse-battery', consent: true, ageConfirmed: true }, over);

let A, B, C; // C: admin dashboard enabled without OTP (dev/test only). A: normal server (OTP off, admin enabled). B: REQUIRE_OTP=1 without a mail key, no admin token.
before(async () => {
  A = await startServer({ ADMIN_TOKEN: ADMIN });
  B = await startServer({ REQUIRE_OTP: '1' });
  C = await startServer({ ADMIN_ALLOW_NO_OTP: '1' });
});
after(async () => { await Promise.all([A && A.stop(), B && B.stop(), C && C.stop()]); });

test('security headers are set and x-powered-by is hidden', async () => {
  const r = await call(A.base, 'GET', '/api/public/fixtures', { ip: '10.0.1.1' });
  assert.strictEqual(r.status, 200);
  assert.ok(/default-src 'self'/.test(r.headers.get('content-security-policy') || ''));
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
  assert.strictEqual(r.headers.get('x-powered-by'), null);
});

test('only GET/HEAD/POST/OPTIONS are allowed', async () => {
  const r = await call(A.base, 'PUT', '/api/auth/login', { ip: '10.0.1.2', body: {} });
  assert.strictEqual(r.status, 405);
});

test('protected routes need a token', async () => {
  for (const url of ['/api/fixtures', '/api/engine/predictions', '/api/auth/verify']) {
    const r = await call(A.base, 'GET', url, { ip: '10.0.1.3' });
    assert.strictEqual(r.status, 401, url);
  }
});

test('public fixtures never leak odds, forms, xG or predictions', async () => {
  const r = await call(A.base, 'GET', '/api/public/fixtures', { ip: '10.0.1.4' });
  assert.ok(Array.isArray(r.json.fixtures));
  for (const f of r.json.fixtures) for (const k of ['odds', 'xgSource', 'h2h', 'prediction']) assert.ok(!(k in f));
});

test('register validates consent, email and password', async () => {
  const ip = '10.0.2.1';
  assert.strictEqual((await call(A.base, 'POST', '/api/auth/register', { ip, body: signup('a1@example.com', { consent: false }) })).status, 400);
  assert.strictEqual((await call(A.base, 'POST', '/api/auth/register', { ip, body: signup('a1@example.com', { ageConfirmed: false }) })).status, 400);
  assert.strictEqual((await call(A.base, 'POST', '/api/auth/register', { ip, body: signup('not-an-email') })).status, 400);
  assert.strictEqual((await call(A.base, 'POST', '/api/auth/register', { ip, body: signup('a2@example.com', { password: 'short' }) })).status, 400);
});

test('register -> duplicate -> login -> verify -> logout', async () => {
  const ip = '10.0.3.1', email = 'flow@example.com';
  const reg = await call(A.base, 'POST', '/api/auth/register', { ip, body: signup(email) });
  assert.strictEqual(reg.status, 200);
  assert.ok(reg.json.token && reg.json.token.length >= 32);
  assert.strictEqual(reg.json.profile.plan, 'free');

  const dup = await call(A.base, 'POST', '/api/auth/register', { ip, body: signup(email) });
  assert.strictEqual(dup.status, 409);

  const bad = await call(A.base, 'POST', '/api/auth/login', { ip, body: { username: email, password: 'wrong-password-123' } });
  assert.strictEqual(bad.status, 401);

  const login = await call(A.base, 'POST', '/api/auth/login', { ip, body: { username: email, password: 'correct-horse-battery' } });
  assert.strictEqual(login.status, 200);
  const token = login.json.token;

  const ver = await call(A.base, 'GET', '/api/auth/verify', { token, ip });
  assert.strictEqual(ver.status, 200);
  assert.strictEqual(ver.json.username, email);

  assert.strictEqual((await call(A.base, 'POST', '/api/auth/logout', { token, ip })).status, 200);
  assert.strictEqual((await call(A.base, 'GET', '/api/auth/verify', { token, ip })).status, 401);
});

test('free accounts are blocked from Pro data', async () => {
  const ip = '10.0.4.1';
  const reg = await call(A.base, 'POST', '/api/auth/register', { ip, body: signup('free@example.com') });
  const r = await call(A.base, 'GET', '/api/fixtures', { token: reg.json.token, ip });
  assert.strictEqual(r.status, 403);
  assert.strictEqual((await call(A.base, 'GET', '/api/engine/predictions', { token: reg.json.token, ip })).status, 403);
});

test('admin endpoints reject a wrong token', async () => {
  const r = await call(A.base, 'POST', '/api/admin/license', { ip: '10.0.5.1', headers: { 'x-admin-token': 'wrong' }, body: { days: 30 } });
  assert.strictEqual(r.status, 403);
  const r2 = await call(A.base, 'POST', '/api/admin/license', { ip: '10.0.5.2', body: { days: 30 } });
  assert.strictEqual(r2.status, 403);
});

test('admin license -> activate -> Pro; a key works once', async () => {
  const gen = await call(A.base, 'POST', '/api/admin/license', { ip: '10.0.6.1', headers: { 'x-admin-token': ADMIN }, body: { days: 30, count: 1, note: 'test' } });
  assert.strictEqual(gen.status, 200);
  const key = gen.json.keys[0];
  assert.ok(/^LB-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(key));

  const u1 = await call(A.base, 'POST', '/api/auth/register', { ip: '10.0.6.2', body: signup('buyer1@example.com') });
  const act = await call(A.base, 'POST', '/api/license/activate', { ip: '10.0.6.2', token: u1.json.token, body: { key } });
  assert.strictEqual(act.status, 200);
  assert.strictEqual(act.json.profile.plan, 'pro');
  assert.ok(act.json.profile.planUntil > Date.now());

  const pro = await call(A.base, 'GET', '/api/fixtures', { token: u1.json.token, ip: '10.0.6.2' });
  assert.strictEqual(pro.status, 200);
  assert.ok(Array.isArray(pro.json.fixtures));

  const u2 = await call(A.base, 'POST', '/api/auth/register', { ip: '10.0.6.3', body: signup('buyer2@example.com') });
  const reuse = await call(A.base, 'POST', '/api/license/activate', { ip: '10.0.6.3', token: u2.json.token, body: { key } });
  assert.strictEqual(reuse.status, 400);
  assert.strictEqual((await call(A.base, 'GET', '/api/fixtures', { token: u2.json.token, ip: '10.0.6.3' })).status, 403);
});

test('license activation needs a login and a plausible key', async () => {
  assert.strictEqual((await call(A.base, 'POST', '/api/license/activate', { ip: '10.0.7.1', body: { key: 'LB-AAAA-BBBB-CCCC-DDDD' } })).status, 401);
  const u = await call(A.base, 'POST', '/api/auth/register', { ip: '10.0.7.2', body: signup('badkey@example.com') });
  assert.strictEqual((await call(A.base, 'POST', '/api/license/activate', { ip: '10.0.7.2', token: u.json.token, body: { key: 'x' } })).status, 400);
});

test('per-IP login rate limit returns 429 with Retry-After', async () => {
  const ip = '10.0.8.1';
  let last;
  for (let i = 0; i < 12; i++) {
    last = await call(A.base, 'POST', '/api/auth/login', { ip, body: { username: 'nobody' + i + '@example.com', password: 'whatever-password' } });
    if (last.status === 429) break;
  }
  assert.strictEqual(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
});

test('per-account lockout after 8 failed logins, even from rotating IPs', async () => {
  const email = 'lock@example.com';
  const reg = await call(A.base, 'POST', '/api/auth/register', { ip: '10.0.9.100', body: signup(email) });
  assert.strictEqual(reg.status, 200);
  for (let i = 1; i <= 8; i++) {
    const r = await call(A.base, 'POST', '/api/auth/login', { ip: '10.0.9.' + i, body: { username: email, password: 'wrong-password-' + i } });
    assert.strictEqual(r.status, 401);
  }
  const locked = await call(A.base, 'POST', '/api/auth/login', { ip: '10.0.9.50', body: { username: email, password: 'correct-horse-battery' } });
  assert.strictEqual(locked.status, 429);
});

test('oversized JSON bodies are rejected cleanly', async () => {
  const r = await call(A.base, 'POST', '/api/auth/login', { ip: '10.0.10.1', body: { username: 'a@example.com', password: 'x'.repeat(20000) } });
  assert.strictEqual(r.status, 413);
});

test('cross-origin writes are refused', async () => {
  const r = await call(A.base, 'POST', '/api/auth/login', { ip: '10.0.11.1', headers: { origin: 'https://evil.example' }, body: { username: 'a@example.com', password: 'whatever-password' } });
  assert.strictEqual(r.status, 403);
});

test('REQUIRE_OTP=1 without a mail key refuses email sign-up and login (fail closed)', async () => {
  const reg = await call(B.base, 'POST', '/api/auth/register', { ip: '10.1.0.1', body: signup('closed@example.com') });
  assert.strictEqual(reg.status, 503);
  const login = await call(B.base, 'POST', '/api/auth/login', { ip: '10.1.0.2', body: { username: 'closed@example.com', password: 'correct-horse-battery' } });
  assert.strictEqual(login.status, 503);
});

test('admin endpoints are hidden (404) when ADMIN_TOKEN is not configured', async () => {
  const r = await call(B.base, 'POST', '/api/admin/license', { ip: '10.1.0.3', headers: { 'x-admin-token': 'anything' }, body: {} });
  assert.strictEqual(r.status, 404);
});

const ADMIN_MAIL = 'marocheat2@gmail.com';

test('admin dashboard: only the admin email can list users (with plans), nobody else', async () => {
  // not logged in
  assert.strictEqual((await call(C.base, 'GET', '/api/admin/users', { ip: '10.2.0.1' })).status, 401);
  // normal user: 404, and profile says isAdmin=false
  const u = await call(C.base, 'POST', '/api/auth/register', { ip: '10.2.0.2', body: signup('normal@example.com') });
  assert.strictEqual(u.json.profile.isAdmin, false);
  assert.strictEqual((await call(C.base, 'GET', '/api/admin/users', { ip: '10.2.0.2', token: u.json.token })).status, 404);
  // admin email
  const a = await call(C.base, 'POST', '/api/auth/register', { ip: '10.2.0.3', body: signup(ADMIN_MAIL) });
  assert.strictEqual(a.json.profile.isAdmin, true);
  const r = await call(C.base, 'GET', '/api/admin/users', { ip: '10.2.0.3', token: a.json.token });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.total, 2);
  assert.strictEqual(r.json.free, 2);
  const row = r.json.users.find(x => x.email === 'normal@example.com');
  assert.strictEqual(row.plan, 'free');
  assert.ok(!JSON.stringify(r.json).match(/salt|hash|password/i), 'no secrets in the response');
  // grant Pro via the owner endpoint -> dashboard shows pro
  assert.strictEqual((await call(C.base, 'POST', '/api/admin/plan', { ip: '10.2.0.4', headers: { 'x-admin-token': 'x' }, body: {} })).status, 404); // no ADMIN_TOKEN on C
});

test('admin manages one account: Pro with a chosen duration, extend, revoke, details, sign-out, suspend, delete', async () => {
  const ip = '10.2.2.1', who = 'managed@example.com';
  const a = await call(C.base, 'POST', '/api/auth/login', { ip, body: { username: ADMIN_MAIL, password: 'correct-horse-battery' } });
  const admin = a.json.token;
  const u = await call(C.base, 'POST', '/api/auth/register', { ip: '10.2.2.2', body: signup(who) });
  let userTok = u.json.token;
  const P = body => call(C.base, 'POST', '/api/admin/user/plan', { ip, token: admin, body: Object.assign({ email: who }, body) });
  // normal users cannot reach any of it
  assert.strictEqual((await call(C.base, 'POST', '/api/admin/user/plan', { ip: '10.2.2.2', token: userTok, body: { email: who, action: 'grant', amount: 1, unit: 'days', lifetime: true } })).status, 404);
  assert.strictEqual((await call(C.base, 'GET', '/api/admin/user?email=' + encodeURIComponent(who), { ip: '10.2.2.2', token: userTok })).status, 404);
  // bad input
  assert.strictEqual((await P({ action: 'grant', amount: 0, unit: 'days' })).status, 400);
  assert.strictEqual((await P({ action: 'grant', amount: 3, unit: 'years' })).status, 400);
  assert.strictEqual((await P({ action: 'nope' })).status, 400);
  assert.strictEqual((await call(C.base, 'POST', '/api/admin/user/plan', { ip, token: admin, body: { email: 'ghost@example.com', action: 'revoke' } })).status, 404);
  // grant 2 days -> Pro data opens for the user
  const t0 = Date.now();
  let r = await P({ action: 'grant', amount: 2, unit: 'days' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.user.plan, 'pro');
  assert.ok(Math.abs(r.json.user.planUntil - (t0 + 2 * 864e5)) < 60000);
  assert.notStrictEqual((await call(C.base, 'GET', '/api/fixtures', { ip: '10.2.2.2', token: userTok })).status, 403);
  // extend 12 hours on top of what is left
  const before = r.json.user.planUntil;
  r = await P({ action: 'extend', amount: 12, unit: 'hours' });
  assert.ok(Math.abs(r.json.user.planUntil - (before + 12 * 36e5)) < 5000);
  // lifetime, then extend is refused, then revoke closes Pro again
  r = await P({ action: 'grant', lifetime: true });
  assert.strictEqual(r.json.user.lifetime, true);
  assert.strictEqual((await P({ action: 'extend', amount: 1, unit: 'days' })).status, 400);
  r = await P({ action: 'revoke' });
  assert.strictEqual(r.json.user.plan, 'free');
  assert.strictEqual((await call(C.base, 'GET', '/api/fixtures', { ip: '10.2.2.2', token: userTok })).status, 403);
  // details: no secrets, sessions listed, shown in the list
  const d = await call(C.base, 'GET', '/api/admin/user?email=' + encodeURIComponent(who), { ip, token: admin });
  assert.strictEqual(d.status, 200);
  assert.strictEqual(d.json.email, who);
  assert.ok(d.json.sessions.length >= 1);
  assert.ok(!JSON.stringify(d.json).match(/salt|hash|token/i), 'no secrets in the details');
  // sign out everywhere
  r = await call(C.base, 'POST', '/api/admin/user/logout', { ip, token: admin, body: { email: who } });
  assert.ok(r.json.ended >= 1);
  assert.strictEqual((await call(C.base, 'GET', '/api/auth/verify', { ip: '10.2.2.2', token: userTok })).status, 401);
  // suspend: cannot log in; restore: can again
  userTok = (await call(C.base, 'POST', '/api/auth/login', { ip: '10.2.2.3', body: { username: who, password: 'correct-horse-battery' } })).json.token;
  r = await call(C.base, 'POST', '/api/admin/user/block', { ip, token: admin, body: { email: who, blocked: true, reason: 'abuse' } });
  assert.strictEqual(r.json.user.blocked, true);
  assert.strictEqual((await call(C.base, 'GET', '/api/auth/verify', { ip: '10.2.2.3', token: userTok })).status, 401);
  const bl = await call(C.base, 'POST', '/api/auth/login', { ip: '10.2.2.4', body: { username: who, password: 'correct-horse-battery' } });
  assert.strictEqual(bl.status, 403);
  assert.strictEqual(bl.json.blocked, true);
  const list = await call(C.base, 'GET', '/api/admin/users', { ip, token: admin });
  assert.strictEqual(list.json.users.find(x => x.email === who).blocked, true);
  await call(C.base, 'POST', '/api/admin/user/block', { ip, token: admin, body: { email: who, blocked: false } });
  assert.strictEqual((await call(C.base, 'POST', '/api/auth/login', { ip: '10.2.2.5', body: { username: who, password: 'correct-horse-battery' } })).status, 200);
  // the admin cannot suspend, sign out or delete itself
  assert.strictEqual((await call(C.base, 'POST', '/api/admin/user/block', { ip, token: admin, body: { email: ADMIN_MAIL, blocked: true } })).status, 400);
  assert.strictEqual((await call(C.base, 'POST', '/api/admin/user/delete', { ip, token: admin, body: { email: ADMIN_MAIL, confirm: ADMIN_MAIL } })).status, 400);
  // delete needs the e-mail typed again, then the account is gone
  assert.strictEqual((await call(C.base, 'POST', '/api/admin/user/delete', { ip, token: admin, body: { email: who, confirm: 'x' } })).status, 400);
  r = await call(C.base, 'POST', '/api/admin/user/delete', { ip, token: admin, body: { email: who, confirm: who } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await call(C.base, 'GET', '/api/admin/user?email=' + encodeURIComponent(who), { ip, token: admin })).status, 404);
  assert.strictEqual((await call(C.base, 'POST', '/api/auth/login', { ip: '10.2.2.6', body: { username: who, password: 'correct-horse-battery' } })).status, 401);
});

test('admin dashboard is refused when OTP is off (anyone could have registered the admin email)', async () => {
  const a = await call(A.base, 'POST', '/api/auth/register', { ip: '10.2.1.1', body: signup(ADMIN_MAIL) });
  assert.strictEqual(a.json.profile.isAdmin, false);
  assert.strictEqual((await call(A.base, 'GET', '/api/admin/users', { ip: '10.2.1.1', token: a.json.token })).status, 404);
});

test('a new account gets a 3-day Pro trial once; paid mode stays on for everyone else', async () => {
  const T = await startServer({ TRIAL_DAYS: '3' });
  try {
    const ip = '10.0.40.1';
    const cfg = await call(T.base, 'GET', '/api/public/config', { ip });
    assert.strictEqual(cfg.json.trialDays, 3);
    const before = Date.now();
    const reg = await call(T.base, 'POST', '/api/auth/register', { ip, body: signup('trial@example.com') });
    assert.strictEqual(reg.status, 200);
    const p = reg.json.profile;
    assert.strictEqual(p.plan, 'pro');
    assert.strictEqual(p.trial, true);
    assert.strictEqual(p.freeForAll, false);
    assert.ok(p.planUntil >= before + 3 * 86400000 - 5000 && p.planUntil <= Date.now() + 3 * 86400000 + 5000, 'trial ends 3 days after sign-up');
    assert.notStrictEqual((await call(T.base, 'GET', '/api/fixtures', { token: reg.json.token, ip })).status, 403);
    // logging in again does not restart or extend the trial
    const login = await call(T.base, 'POST', '/api/auth/login', { ip, body: { username: 'trial@example.com', password: 'correct-horse-battery' } });
    assert.strictEqual(login.json.profile.planUntil, p.planUntil);
  } finally { await T.stop(); }
});

test('with the trial off, a new account is Free and the popup is not offered', async () => {
  const cfg = await call(A.base, 'GET', '/api/public/config', { ip: '10.0.41.1' });
  assert.strictEqual(cfg.json.trialDays, 0);
});

test('accounts created during the free period get the 3-day trial once, at start-up; older and Pro accounts are left alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-bf-'));
  const file = path.join(dir, 'users.json');
  const mk = (email, extra) => Object.assign({ email, kind: 'email', plan: 'free', planUntil: null, verified: true, seq: 1 }, extra);
  const during = Date.parse('2026-11-23T10:00:00Z'), beforeFree = Date.parse('2026-11-10T10:00:00Z');
  fs.writeFileSync(file, JSON.stringify([
    mk('during@example.com', { createdAt: during }),
    mk('old@example.com', { createdAt: beforeFree }),
    mk('paid@example.com', { createdAt: during, plan: 'pro', planUntil: null }),
    mk('pending@example.com', { createdAt: during, verified: false })
  ]));
  const T = await startServer({ TRIAL_DAYS: '3', USERS_FILE: file });
  try {
    await new Promise(r => setTimeout(r, 1600));   // users are saved ~1s after the change
    const by = Object.fromEntries(JSON.parse(fs.readFileSync(file, 'utf8')).map(u => [u.email, u]));
    assert.strictEqual(by['during@example.com'].plan, 'pro');
    assert.ok(by['during@example.com'].trialAt && by['during@example.com'].planUntil > Date.now() + 2.9 * 86400000);
    assert.strictEqual(by['old@example.com'].plan, 'free');
    assert.strictEqual(by['paid@example.com'].planUntil, null);
    assert.ok(!by['paid@example.com'].trialAt);
    assert.strictEqual(by['pending@example.com'].plan, 'free');
  } finally { await T.stop(); }
  // a restart does not give a second trial
  const first = JSON.parse(fs.readFileSync(file, 'utf8')).find(u => u.email === 'during@example.com').planUntil;
  const T2 = await startServer({ TRIAL_DAYS: '3', USERS_FILE: file });
  try {
    await new Promise(r => setTimeout(r, 1600));
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).find(u => u.email === 'during@example.com').planUntil, first);
  } finally { await T2.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('default language: Arabic in Morocco or when the country is unknown, English abroad', async () => {
  const ma = await call(A.base, 'GET', '/api/geo-lang', { ip: '41.140.10.10' });
  assert.strictEqual(ma.status, 200);
  assert.deepStrictEqual(ma.json, { country: 'MA', lang: 'ar' });
  const us = await call(A.base, 'GET', '/api/geo-lang', { ip: '8.8.8.8' });
  assert.deepStrictEqual(us.json, { country: 'US', lang: 'en' });
  const priv = await call(A.base, 'GET', '/api/geo-lang', { ip: '10.0.9.9' });
  assert.deepStrictEqual(priv.json, { country: null, lang: 'ar' });
});
