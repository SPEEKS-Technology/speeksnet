// GITHUB-WEBHOOK SCENARIOS — how GitHub sync moves tickets, replayed against an
// in-memory database. Not a browser check: the function is Deno, so this builds a
// Node-loadable copy (imports stripped, Deno stubbed, Run exported) in the temp
// folder and drives Run directly. GitHub itself is stubbed (included / checks).
//
//   node --experimental-strip-types scripts/github-webhook-sim.mjs
//
// Written for the 2026-11-29 launch review, which found five ways the sync moved
// tickets wrongly; each scenario below FAILED on the code before the fix (#1
// branch tickets never reached Done, #2 an old commit made one Done early, #3 a
// PR that only mentioned a ticket shipped it, #3 a replay re-shipped a reopened
// one, #4 a branch name kept pulling back a ticket a dev had moved off). Add a
// scenario when you change how Run moves a ticket. Needs Node 22.6+.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

// The repo root by default; another checkout's root as the first argument.
const scriptDir = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
const repo = process.argv[2] || path.resolve(scriptDir, '..');
const here = os.tmpdir();
let src = fs.readFileSync(path.join(repo, 'supabase/functions/github-webhook/index.ts'), 'utf8');
src = src.replace(/^import .*$/gm, '')
  .replace(/Deno\.serve\(/, 'const __serve = (')
  .replace(/^export const /gm, 'const ');
src = 'const Deno = { env: { get: () => "" } };\n' + src + '\nexport { Run };\n';
const out = path.join(here, 'speeksnet-webhook-sim-' + process.pid + '.ts');
fs.writeFileSync(out, src);
const { Run } = await import(pathToFileURL(out).href);

// ---- a tiny PostgREST-shaped fake ----
function db(tables) {
  let seq = 1000;
  const T = (n) => (tables[n] ||= []);
  return {
    tables,
    rpc: async () => ({ data: 14, error: null }),
    from(name) {
      const q = { f: [], op: 'select', ord: null, lim: null, one: null };
      const match = (r) => q.f.every((fn) => fn(r));
      const run = () => {
        const rows = T(name);
        if (q.op === 'insert') {
          const list = Array.isArray(q.val) ? q.val : [q.val];
          const made = list.map((v) => {
            if (name === 'dev_ticket_links' && rows.some((r) => r.ticket_id === v.ticket_id && r.kind === v.kind && r.ref === v.ref))
              return { __dup: true };
            const r = { id: ++seq, created_at: new Date(Date.now() + seq).toISOString(), ...v }; rows.push(r); return r;
          });
          if (made.some((m) => m.__dup)) return { data: null, error: { message: 'duplicate key' } };
          return { data: q.one ? made[0] : made, error: null };
        }
        if (q.op === 'update') {
          const hit = rows.filter(match); hit.forEach((r) => Object.assign(r, q.val));
          return { data: q.one ? (hit[0] || null) : hit, error: null };
        }
        if (q.op === 'upsert') { rows.push({ ...q.val }); return { data: null, error: null }; }
        if (q.op === 'delete') { tables[name] = rows.filter((r) => !match(r)); return { data: null, error: null }; }
        let hit = rows.filter(match);
        if (q.ord) hit = [...hit].sort((a, b) => (a[q.ord.c] > b[q.ord.c] ? 1 : -1) * (q.ord.asc ? 1 : -1));
        if (q.lim != null) hit = hit.slice(0, q.lim);
        return { data: q.one ? (hit[0] || null) : hit, error: null };
      };
      const b = {
        select() { return b; },
        eq(c, v) { q.f.push((r) => String(r[c]) === String(v)); return b; },
        neq(c, v) { q.f.push((r) => String(r[c]) !== String(v)); return b; },
        in(c, vs) { q.f.push((r) => vs.map(String).includes(String(r[c]))); return b; },
        is(c, v) { q.f.push((r) => (r[c] ?? null) === v); return b; },
        not(c, op, v) { q.f.push((r) => (r[c] ?? null) !== v); return b; },
        gte(c, v) { q.f.push((r) => r[c] >= v); return b; },
        gt(c, v) { q.f.push((r) => r[c] != null && r[c] > v); return b; },
        // release()'s "this tag or this release id": matched on either.
        or(expr) {
          const parts = String(expr).split(',').map((p) => p.match(/^(\w+)\.eq\.(.*)$/)).filter(Boolean);
          q.f.push((r) => parts.some(([, c, v]) => String(r[c]) === v.replace(/^"|"$/g, '')));
          return b;
        },
        order(c, o) { q.ord = { c, asc: !o || o.ascending !== false }; return b; },
        limit(n) { q.lim = n; return b; },
        maybeSingle() { q.one = true; return Promise.resolve(run()); },
        single() { q.one = true; return Promise.resolve(run()); },
        update(v) { q.op = 'update'; q.val = v; return b; },
        insert(v) { q.op = 'insert'; q.val = v; return b; },
        upsert(v) { q.op = 'upsert'; q.val = v; return b; },
        delete() { q.op = 'delete'; return b; },
        then(res, rej) { return Promise.resolve(run()).then(res, rej); },
      };
      return b;
    },
  };
}
function mkRun(sb, live, inMain = new Set()) {
  const r = new Run(sb, live);
  r.actor = { name: 'GitHub', id: null };
  r.included = async (sha) => inMain.has(sha);
  r.checks = async () => [];
  return r;
}
const ticket = (id, status, branch = null) => ({ id, status, branch, github_number: null });
const PR = (n, head, extra = {}) => ({ number: n, title: `PR ${n}`, body: '', state: 'closed', draft: false,
  merged_at: new Date().toISOString(), merge_commit_sha: `m${n}`, base: { ref: 'pre-release' },
  head: { ref: head, sha: `h${n}`, repo: { full_name: 'SPEEKS-Technology/speeksnet' } }, html_url: `u${n}`, user: { login: 'back707' }, ...extra });
let fails = 0;
const check = (name, ok, why) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  — ' + why}`); if (!ok) fails++; };
const get = (sb, id) => sb.tables.dev_tickets.find((t) => t.id === id);

// #1 a branch ticket no commit names reaches Done once its merge is on main
{
  const sb = db({ dev_tickets: [ticket(700, 'in_progress', 'feat/x')], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [] });
  await mkRun(sb, true).pr(PR(600, 'feat/x'), 'closed');
  check('#1 merge moves the branch ticket to pre-release', get(sb, 700).status === 'on_prerelease', get(sb, 700).status);
  await mkRun(sb, false, new Set(['m600'])).reachedMain();
  check('#1 …and to Done when the merge commit is on main', get(sb, 700).status === 'done', get(sb, 700).status);
}
// #2 an old commit already on main doesn't make it Done early
{
  const sb = db({ dev_tickets: [ticket(701, 'in_progress', 'feat/y')], dev_ticket_events: [],
    dev_ticket_links: [{ id: 1, ticket_id: 701, kind: 'commit', ref: 'old', sha: 'old' }], dev_prerelease_prs: [] });
  await mkRun(sb, true).pr(PR(601, 'feat/y'), 'closed');
  await mkRun(sb, false, new Set(['old'])).reachedMain();
  check('#2 an old groundwork commit on main does not mark it Done', get(sb, 701).status === 'on_prerelease', get(sb, 701).status);
}
// #3 a PR that only mentions a ticket on another branch leaves it there
{
  const sb = db({ dev_tickets: [ticket(571, 'in_progress', 'feat/b')], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [] });
  await mkRun(sb, true).pr(PR(602, 'feat/a', { body: 'Part of SN-571' }), 'closed');
  check('#3 "Part of SN-571" on feat/a leaves SN-571 on feat/b', get(sb, 571).status === 'in_progress' && get(sb, 571).branch === 'feat/b', JSON.stringify(get(sb, 571)));
  check('#3 …but it is still linked', sb.tables.dev_ticket_links.some((l) => l.ticket_id === 571 && l.ref === '602'), 'no link');
}
// #3 still ships a ticket on no branch that a live merge names
{
  const sb = db({ dev_tickets: [ticket(572, 'backlog')], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [] });
  await mkRun(sb, true).pr(PR(603, 'feat/c', { body: 'Closes SN-572' }), 'closed');
  check('#3 "Closes SN-572" on a live merge ships an unplaced ticket', get(sb, 572).status === 'on_prerelease', get(sb, 572).status);
}
// #3 a replay of an OLD merge doesn't ship a reopened ticket
{
  const sb = db({ dev_tickets: [ticket(573, 'backlog')], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [] });
  await mkRun(sb, false).pr(PR(604, 'feat/d', { body: 'Closes SN-573', merged_at: new Date(Date.now() - 20 * 86400000).toISOString() }), null);
  check('#3 a reconcile replay of a 20-day-old merge leaves it in the Backlog', get(sb, 573).status === 'backlog', get(sb, 573).status);
}
// #4 a branch name attaches a ticket the first time only
{
  const sb = db({ dev_tickets: [ticket(565, 'backlog')], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [] });
  await mkRun(sb, true).branch('fix/sn-565-x', 'a1');
  check('#4 first push of fix/sn-565-x puts SN-565 on it, In progress', get(sb, 565).branch === 'fix/sn-565-x' && get(sb, 565).status === 'in_progress', JSON.stringify(get(sb, 565)));
  // A dev drags it back to the Backlog (what dev-tickets to_branch null does).
  Object.assign(get(sb, 565), { branch: null, status: 'backlog' });
  sb.tables.dev_ticket_events.push({ id: 9, ticket_id: 565, kind: 'branch', from_value: 'fix/sn-565-x', to_value: null });
  await mkRun(sb, false).branch('fix/sn-565-x', 'a2');
  check('#4 …after a dev moves it back, the nightly reconcile leaves it there', get(sb, 565).branch === null && get(sb, 565).status === 'backlog', JSON.stringify(get(sb, 565)));
}
// ---- 2026-12-01 audit -------------------------------------------------------
// C3 a release made by hand takes the tickets Done on the next update with it
{
  const sb = db({ dev_tickets: [{ ...ticket(720, 'done'), release_id: 14 }, { ...ticket(721, 'on_prerelease'), release_id: 14 }],
    dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [], dev_releases: [{ id: 14, status: 'in_progress', version: null }] });
  const run = mkRun(sb, true);
  await run.release({ id: 900, tag_name: 'v3.15.0', name: 'v3.15.0', draft: false, published_at: new Date().toISOString() });
  const rel = sb.tables.dev_releases.find((r) => r.version === 'v3.15.0');
  check('C3 a published release is recorded', !!rel, JSON.stringify(sb.tables.dev_releases));
  check('C3 …and the Done tickets on the next update move onto it', rel && get(sb, 720).release_id === rel.id, JSON.stringify(get(sb, 720)));
  check('C3 …but one still on pre-release stays on the next update', get(sb, 721).release_id === 14, JSON.stringify(get(sb, 721)));
  check('C3 …with a history line saying where it shipped', sb.tables.dev_ticket_events.some((e) => e.ticket_id === 720 && e.kind === 'release' && /v3\.15\.0/.test(e.note)), JSON.stringify(sb.tables.dev_ticket_events));
  check('M1 a release counts as a change (the open suites are told)', run.changed === true, String(run.changed));
}
// M2 an open PR is the PR of the tickets on its branch, SN-n or not
{
  const sb = db({ dev_tickets: [ticket(710, 'in_progress', 'feat/e')], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [] });
  await mkRun(sb, true).pr(PR(605, 'feat/e', { merged_at: null, state: 'open', title: 'Sort the list' }), 'opened');
  check('M2 an open PR with no SN-n links the ticket on its branch', sb.tables.dev_ticket_links.some((l) => l.ticket_id === 710 && l.kind === 'pr' && l.ref === '605'), JSON.stringify(sb.tables.dev_ticket_links));
  check('M2 …and moves it to In review', get(sb, 710).status === 'in_review', get(sb, 710).status);
}
// M2 a merge seen for the first time still gets its checks
{
  const sb = db({ dev_tickets: [ticket(711, 'in_progress', 'feat/f')], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [] });
  const run = mkRun(sb, true);
  run.checks = async () => [{ kind: 'function', level: 'todo', text: 'Deploy the x function' }];
  await run.pr(PR(606, 'feat/f'), 'closed');
  const l = sb.tables.dev_ticket_links.find((x) => x.ticket_id === 711 && x.ref === '606');
  check('M2 a PR first seen merged is checked, and the checks are on its link', l && Array.isArray(l.checks) && l.checks.length === 1, JSON.stringify(l));
  check('M1 a merge into pre-release counts as a change', run.changed === true, String(run.changed));
}
// M3 the cache-buster check wants every page that loads the file
{
  const run = mkRun(db({}), true);
  const bump = (f, file) => ({ filename: f, status: 'modified', patch: `-<script src="${file}?v=1">\n+<script src="${file}?v=2">` });
  const six = ['index.html', 'operations.html', 'b2b.html', 'workspace.html', 'stats.html', 'docs.html'];
  const one = await run.checksFor([{ filename: 'speeks.js', status: 'modified' }, bump('index.html', 'speeks.js')], 'feat/g');
  check('M3 speeks.js with one page bumped warns, naming the other five', one.length === 1 && one[0].level === 'warn' && /operations\.html/.test(one[0].text) && !/index\.html/.test(one[0].text), JSON.stringify(one));
  const all = await run.checksFor([{ filename: 'speeks.js', status: 'modified' }, ...six.map((p) => bump(p, 'speeks.js'))], 'feat/g');
  check('M3 …all six bumped is ok', all.length === 1 && all[0].level === 'ok', JSON.stringify(all));
  const dev = await run.checksFor([{ filename: 'dev.js', status: 'modified' }], 'feat/g');
  check('M3 dev.js changed without dev.html bumped warns', dev.length === 1 && dev[0].level === 'warn' && /dev\.html/.test(dev[0].text), JSON.stringify(dev));
  const devOk = await run.checksFor([{ filename: 'dev.css', status: 'modified' }, bump('dev.html', 'dev.css')], 'feat/g');
  check('M3 …with dev.html bumped is ok', devOk.length === 1 && devOk[0].level === 'ok', JSON.stringify(devOk));
}
// C3 (final check) an EDIT to an old release, or a release older than the
// newest, never takes the tickets that shipped since
{
  const old = new Date(Date.now() - 20 * 86400000).toISOString(), newer = new Date(Date.now() - 86400000).toISOString();
  const mk = () => db({ dev_tickets: [{ ...ticket(730, 'done'), release_id: 14 }], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [],
    dev_releases: [{ id: 14, status: 'in_progress', version: null }, { id: 60, status: 'published', version: 'v3.13.0', github_release_id: 800, published_at: old },
      { id: 61, status: 'published', version: 'v3.14.0', github_release_id: 801, published_at: newer }] });
  let sb = mk();
  await mkRun(sb, true).release({ id: 800, tag_name: 'v3.13.0', name: 'v3.13.0', draft: false, published_at: old }, false);
  check('C3 an edit to an old release leaves the shipped tickets where they are', get(sb, 730).release_id === 14, JSON.stringify(get(sb, 730)));
  sb = mk();
  await mkRun(sb, true).release({ id: 800, tag_name: 'v3.13.0', name: 'v3.13.0', draft: false, published_at: old }, true);
  check('C3 …and so does a release that is not the newest', get(sb, 730).release_id === 14, JSON.stringify(get(sb, 730)));
}
// M2 (final check) a PR that links no ticket isn't checked (nowhere to show it)
{
  const sb = db({ dev_tickets: [], dev_ticket_events: [], dev_ticket_links: [], dev_prerelease_prs: [] });
  const run = mkRun(sb, true);
  let called = 0;
  run.checks = async () => { called++; return []; };
  await run.pr(PR(607, 'feat/h', { merged_at: null, state: 'open' }), 'opened');
  await run.pr(PR(608, 'feat/i'), 'closed');
  check('M2 a PR with no tickets spends no GitHub calls on checks', called === 0, `${called} check runs`);
}
// M2 (final check) a ticket linked later gets the checks already on record
{
  const sb = db({ dev_tickets: [ticket(712, 'in_progress', 'feat/j')], dev_ticket_events: [],
    dev_ticket_links: [{ id: 5, ticket_id: 999, kind: 'pr', ref: '609', head_sha: 'h609', checks: [{ kind: 'function', level: 'todo', text: 'Deploy y' }] }], dev_prerelease_prs: [] });
  const run = mkRun(sb, true);
  let called = 0;
  run.checks = async () => { called++; return []; };
  await run.pr(PR(609, 'feat/j', { merged_at: null, state: 'open' }), 'synchronize');
  const l = sb.tables.dev_ticket_links.find((x) => x.ticket_id === 712 && x.ref === '609');
  check('M2 unchanged code: no re-check, and the new link carries the checks on record', called === 0 && l && l.checks && l.checks.length === 1, `called ${called}, link ${JSON.stringify(l)}`);
}
fs.rmSync(out);
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
