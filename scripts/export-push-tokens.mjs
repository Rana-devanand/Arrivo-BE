// Lists every user who has a push (FCM) token saved, with their devices.
//
//   node --env-file=.env scripts/export-push-tokens.mjs            -> table on screen (tokens masked) + CSV file
//   node --env-file=.env scripts/export-push-tokens.mjs --json     -> JSON file instead of CSV
//   node --env-file=.env scripts/export-push-tokens.mjs --print    -> also print full tokens on screen
//
// Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from backend/.env (server-only keys, never commit them).
// The file is written to backend/exports/, which is git-ignored. It holds full tokens and emails: treat it as
// private and delete it when you are done. Read-only: nothing in the database is changed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';

const args = new Set(process.argv.slice(2));
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are missing. Run: node --env-file=.env scripts/export-push-tokens.mjs');
  process.exit(1);
}

const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

async function allDevices() {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from('devices')
      .select('id, owner_id, platform, push_token, updated_at')
      .order('updated_at', { ascending: false })
      .range(from, from + 999);
    if (error) throw new Error(`devices: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}

/** Emails live in Supabase Auth, not in profiles. */
async function allEmails() {
  const byId = new Map();
  for (let page = 1; ; page += 1) {
    const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`auth users: ${error.message}`);
    for (const u of data.users) byId.set(u.id, u.email ?? '');
    if (data.users.length < 1000) return byId;
  }
}

async function names(ids) {
  const byId = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from('profiles').select('id, display_name').in('id', ids.slice(i, i + 200));
    if (error) throw new Error(`profiles: ${error.message}`);
    for (const p of data) byId.set(p.id, p.display_name ?? '');
  }
  return byId;
}

const mask = (t) => (t.length > 14 ? `${t.slice(0, 6)}...${t.slice(-4)}` : '***');
const csv = (v) => `"${String(v).replaceAll('"', '""')}"`;

const devices = await allDevices();
if (devices.length === 0) {
  console.log('No push tokens are saved yet.');
  process.exit(0);
}
const emails = await allEmails();
const display = await names([...new Set(devices.map((d) => d.owner_id))]);

const rows = devices.map((d) => ({
  email: emails.get(d.owner_id) ?? '',
  name: display.get(d.owner_id) ?? '',
  userId: d.owner_id,
  platform: d.platform,
  deviceId: d.id,
  lastSeen: d.updated_at,
  token: d.push_token,
}));

console.log(`${rows.length} token(s) for ${new Set(rows.map((r) => r.userId)).size} user(s)\n`);
console.table(rows.map((r) => ({ email: r.email, name: r.name, platform: r.platform, lastSeen: r.lastSeen, token: args.has('--print') ? r.token : mask(r.token) })));

mkdirSync('exports', { recursive: true });
const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
const file = `exports/push-tokens-${stamp}.${args.has('--json') ? 'json' : 'csv'}`;
writeFileSync(
  file,
  args.has('--json')
    ? JSON.stringify(rows, null, 2)
    : ['email,name,userId,platform,deviceId,lastSeen,token', ...rows.map((r) => [r.email, r.name, r.userId, r.platform, r.deviceId, r.lastSeen, r.token].map(csv).join(','))].join('\n'),
);
console.log(`\nSaved with full tokens: ${file} (git-ignored, private)`);
