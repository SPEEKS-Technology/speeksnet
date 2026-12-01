// DEV-MCP TOOLS — the speeksnet-dev connector's tools, driven against a fake of
// the two functions it calls (dev-tickets, github-webhook). Like
// github-webhook-sim.mjs: the function is Deno, so this builds a Node-loadable
// copy (imports stripped, Deno and the Supabase client stubbed, call() replaced,
// callTool/TOOLS exported) in the temp folder.
//
//   node --experimental-strip-types scripts/dev-mcp-sim.mjs
//
// What it pins down (2026-11-30, the "as capable as possible" tools): each tool
// sends the right action to the right function, names resolve to developers,
// release history folds an old name+number pair into one update, and the
// instructions say to confirm a delete. Needs Node 22.6+.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const scriptDir = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
const repo = process.argv[2] || path.resolve(scriptDir, '..');
let src = fs.readFileSync(path.join(repo, 'supabase/functions/dev-mcp/index.ts'), 'utf8').replace(/\r\n/g, '\n');
src = src.replace(/^import .*$/gm, '')
  .replace('const sb = createClient(SB_URL, SVC);', 'const sb = null as any;')
  .replace(/async function call\(/, 'async function __realCall(')
  .replace(/Deno\.serve\(/, 'const __serve = (');
src = 'const Deno = { env: { get: () => "" } };\n'
  + 'const __sent: any[] = []; let __data: any = null;\n'
  + 'async function call(fn: string, who: any, body?: any): Promise<any> { __sent.push({ fn, body }); if (!body) return __data;'
  + ' if (body.action === "delete_ticket") return { success: true, github: { result: "deleted", issue: 66 } };'
  + ' if (body.action === "set_next") return { success: true, pipeline: { next: { version: "v4.0.0", size: body.size || "minor", title: body.title || "", needs_title: body.size === "overhaul" } } };'
  + ' if (body.action === "status") return { success: true, ticket: { id: body.id, status: body.to } };'
  + ' if (body.action === "merge_branch") return body.confirm ? { success: true, merged: body.branch, pr: 700, url: "u", moved: ["SN-1001 in_progress→on_prerelease"] } : { success: true, preview: true, branch: body.branch, ships: ["SN-1001 Low one"], blockers: [], warnings: [], confirm: "merge " + body.branch + " into pre-release" };'
  + ' if (body.action === "reconcile") return { success: true, since: "x", counts: { prs: 1, branches: 2 }, linked: 0, moved: [] };'
  + ' return { success: true, ticket: { id: body.id, status: "backlog" } }; }\n'
  + src + '\nexport { callTool, TOOLS, instructions, __sent, };\nexport function __setData(d: any) { __data = d; }\n';
const out = path.join(os.tmpdir(), 'speeksnet-dev-mcp-sim-' + process.pid + '.ts');
fs.writeFileSync(out, src);
const M = await import(pathToFileURL(out).href);

const day = 86400000, now = Date.now();
M.__setData({
  success: true, me: { name: 'Nick Hettinger' },
  devs: [{ id: 'n', name: 'Nick Hettinger' }, { id: 'e', name: 'Ethan Kushnir' }],
  areas: [{ key: 'b2b', label: 'B2B', active: true }],
  tickets: [
    { id: 573, title: 'Customer Callback Fixes', type: 'bug', status: 'done', release_id: 11 },
    { id: 574, title: 'Box Order Export', type: 'suggestion', status: 'done', release_id: 12 },
    { id: 1001, title: 'Low one', type: 'bug', status: 'backlog' },
  ],
  releases: [
    { id: 11, version: null, title: 'Main November Update', status: 'published', published_at: new Date(now - 20 * day).toISOString() },
    { id: 12, version: 'v3.11.0', title: 'v3.11.0', status: 'published', published_at: new Date(now - 20 * day + 23000).toISOString() },
    { id: 13, version: 'v3.12.3', title: 'v3.12.3', status: 'published', published_at: new Date(now - 3 * day).toISOString() },
  ],
});
const who = { userId: 'n', name: 'Nick Hettinger' };
let fails = 0;
const check = (name, ok, why) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  — ' + why}`); if (!ok) fails++; };
const last = () => M.__sent[M.__sent.length - 1];
const posts = () => M.__sent.filter((x) => x.body);

const names = M.TOOLS.map((t) => t.name);
for (const n of ['update_ticket', 'accept_ticket', 'delete_ticket', 'delete_branch', 'set_next_update', 'sync_github', 'release_history']) check(`tool listed: ${n}`, names.includes(n), names.join(','));
check('delete tools are marked destructive', M.TOOLS.filter((t) => /^delete_/.test(t.name)).every((t) => t.annotations.destructiveHint === true), 'hint missing');
check('instructions: confirm before a delete', /explicit yes/i.test(M.instructions(who)), 'no confirm rule');

await M.callTool(who, 'update_ticket', { ticket_id: 'SN-1001', title: 'Sort B2B by brand', assignee: 'ethan' });
const p = posts().slice(-2);
check('update_ticket: an edit to dev-tickets with only the sent fields', p[0].fn === 'dev-tickets' && p[0].body.action === 'edit' && p[0].body.title === 'Sort B2B by brand' && !('description' in p[0].body), JSON.stringify(p[0]));
check('update_ticket: "ethan" resolves to Ethan\'s id and assigns', p[1].body.action === 'assign' && p[1].body.assignee_id === 'e', JSON.stringify(p[1]));
await M.callTool(who, 'update_ticket', { ticket_id: '1001', assignee: 'me' });
check('update_ticket: "me" is the key\'s owner', last().body.assignee_id === 'n', JSON.stringify(last()));
let err = '';
try { await M.callTool(who, 'update_ticket', { ticket_id: '1001', assignee: 'bob' }); } catch (e) { err = e.message; }
check('update_ticket: an unknown name says who the developers are', /Nick Hettinger, Ethan Kushnir/.test(err), err);

await M.callTool(who, 'accept_ticket', { ticket_id: 'SN-1000' });
check('accept_ticket: status → backlog', last().body.action === 'status' && last().body.to === 'backlog' && last().body.id === 1000, JSON.stringify(last()));
check('accept_ticket: only from New (from: triage), so it cannot pull a moved-on ticket back', last().body.from === 'triage', JSON.stringify(last().body));
const del = await M.callTool(who, 'delete_ticket', { ticket_id: '#66' });
check('delete_ticket: to github-webhook, and says what happened on GitHub', last().fn === 'github-webhook' && last().body.action === 'delete_ticket' && /#66 deleted/.test(del.github_issue), JSON.stringify(del));
await M.callTool(who, 'delete_branch', { branch: 'feat/old' });
check('delete_branch: name sent', last().body.action === 'delete_branch' && last().body.name === 'feat/old', JSON.stringify(last()));
const nx = await M.callTool(who, 'set_next_update', { size: 'overhaul' });
check('set_next_update: warns an overhaul needs a title', /needs a title/.test(nx.next_update.warning || ''), JSON.stringify(nx));
err = ''; try { await M.callTool(who, 'set_next_update', {}); } catch (e) { err = e.message; }
check('set_next_update: nothing to set is refused', /size, a title/.test(err), err);
await M.callTool(who, 'sync_github', {});
check('sync_github: a reconcile on github-webhook', last().fn === 'github-webhook' && last().body.action === 'reconcile', JSON.stringify(last()));

const pv = await M.callTool(who, 'merge_branch', { branch: 'feat/x' });
check('merge_branch: no confirm = a preview with the exact phrase, nothing confirmed', pv.preview === true && pv.confirm === 'merge feat/x into pre-release' && !('confirm' in posts().slice(-1)[0].body), JSON.stringify([pv, posts().slice(-1)[0]]));
const mg = await M.callTool(who, 'merge_branch', { branch: 'feat/x', confirm: 'merge feat/x into pre-release' });
check('merge_branch: with the phrase, the merge is asked for and reported', last().body.confirm === 'merge feat/x into pre-release' && mg.merged === 'feat/x' && mg.into === 'pre-release', JSON.stringify(mg));
check('merge_branch: marked destructive; instructions say never to confirm alone', M.TOOLS.find((t) => t.name === 'merge_branch').annotations.destructiveHint === true && /Never fill in confirm/.test(M.instructions(who)), 'missing');
const hist = await M.callTool(who, 'release_history', {});
check('release_history: newest first, the name+number pair folded into one', hist.updates.length === 2 && hist.updates[0].version === 'v3.12.3' && hist.updates[1].name === 'Main November Update', JSON.stringify(hist.updates.map((u) => [u.version, u.name])));
check('release_history: both halves\' tickets in the one update\'s notes', hist.updates[1].tickets === 2 && hist.updates[1].notes.Fixed && hist.updates[1].notes.New, JSON.stringify(hist.updates[1]));
const one = await M.callTool(who, 'release_history', { version: '3.11.0' });
check('release_history: one version, with or without the v', one.version === 'v3.11.0', JSON.stringify(one));

// C4 (2026-12-01 audit): a brand-new branch (ahead 0, no PR) is work, not a leftover;
// only a branch whose PR merged is offered for tidying.
{
  const saved = M.__sent.length;
  M.__setData({ success: true, me: { name: 'Nick Hettinger' }, devs: [], tickets: [], releases: [], pipeline: {},
    branches: [
      { name: 'chore/connector-test', kind: 'untracked', ahead: 0, merged: true, pr_number: null, pr_state: null, sha: 'a' },
      { name: 'feat/closed-unmerged', kind: 'untracked', ahead: 0, merged: true, pr_number: 9, pr_state: 'closed', sha: 'b' },
      { name: 'feat/done', kind: 'untracked', ahead: 0, merged: true, pr_number: 8, pr_state: 'merged', sha: 'c' },
    ] });
  const bd = await M.callTool(who, 'dev_board', {});
  const names = (bd.branches || []).map((b) => b.name);
  check('C4 dev_board: a new empty branch and a closed-unmerged one are branches being built', names.includes('chore/connector-test') && names.includes('feat/closed-unmerged') && !names.includes('feat/done'), names.join(','));
  check('C4 …only the branch whose PR merged is safe to delete', JSON.stringify(bd.merged_branches_safe_to_delete) === JSON.stringify(['feat/done']), JSON.stringify(bd.merged_branches_safe_to_delete));
  M.__sent.length = saved;
}
fs.rmSync(out);
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
