// Counts waitlist referrals in MailerLite and grants reward groups.
// Runs from GitHub Actions. Needs the MAILERLITE_TOKEN repository secret.
// The repo is public, so this script never logs emails or referral codes.

const TOKEN = process.env.MAILERLITE_TOKEN;
if (!TOKEN) {
  console.error('MAILERLITE_TOKEN secret is missing.');
  process.exit(1);
}

const API = 'https://connect.mailerlite.com/api';
const FIELD_KEY = 'referral_count';
const FIELD_NAME = 'Referral count';
const TIERS = [
  { n: 1, group: 'Referral reward: 1 friend' },
  { n: 3, group: 'Referral reward: 3 friends' },
  { n: 10, group: 'Referral reward: 10 friends' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ml(path, opts = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(API + path, {
      ...opts,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
    if (res.status === 429 || res.status >= 500) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      throw new Error(`${opts.method || 'GET'} ${path.split('?')[0]} failed with ${res.status}`);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  throw new Error(`${opts.method || 'GET'} ${path.split('?')[0]} kept failing`);
}

async function ensureField() {
  const { data } = await ml('/fields?limit=100');
  if (data.some((f) => f.key === FIELD_KEY)) return;
  await ml('/fields', { method: 'POST', body: JSON.stringify({ name: FIELD_NAME, type: 'number' }) });
  console.log(`Created field "${FIELD_NAME}".`);
}

async function ensureGroups() {
  const ids = {};
  const { data } = await ml('/groups?limit=250');
  for (const tier of TIERS) {
    let g = data.find((x) => x.name === tier.group);
    if (!g) {
      g = (await ml('/groups', { method: 'POST', body: JSON.stringify({ name: tier.group }) })).data;
      console.log(`Created group "${tier.group}".`);
    }
    ids[tier.n] = g.id;
  }
  return ids;
}

async function allActiveSubscribers() {
  const out = [];
  let cursor = '';
  do {
    const q = `/subscribers?filter[status]=active&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await ml(q);
    out.push(...page.data);
    cursor = page.meta?.next_cursor || '';
  } while (cursor);
  return out;
}

const norm = (v) => (v == null ? '' : String(v).trim().toUpperCase());

// One key per real inbox: lowercase, drop +tags, and drop dots for Gmail addresses.
function inboxKey(email) {
  const e = String(email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return '';
  let user = e.slice(0, at).split('+')[0];
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') user = user.replace(/\./g, '');
  return user + '@' + domain;
}

async function main() {
  await ensureField();
  const groupIds = await ensureGroups();
  const subs = await allActiveSubscribers();

  // Count verified signups per referral code.
  // A referral counts only if the friend is still active (bounced fake addresses drop out),
  // has opened at least one email, and isn't a duplicate of an address already counted
  // (Gmail dots and +tags are treated as the same inbox).
  const counts = new Map();
  const seen = new Set();
  for (const s of subs) {
    const by = norm(s.fields?.referred_by);
    const own = norm(s.fields?.ref_code);
    if (!by || by === own) continue;
    if (!(Number(s.opens_count) > 0)) continue;
    const inbox = inboxKey(s.email);
    if (!inbox || seen.has(inbox)) continue;
    seen.add(inbox);
    counts.set(by, (counts.get(by) || 0) + 1);
  }

  let updated = 0;
  const granted = { 1: 0, 3: 0, 10: 0 };
  for (const s of subs) {
    const code = norm(s.fields?.ref_code);
    if (!code) continue;
    const count = counts.get(code) || 0;
    const stored = Number(s.fields?.[FIELD_KEY]) || 0;
    if (count === stored) continue;

    // Grant every tier newly reached. Joining a group triggers its reward email once.
    for (const tier of TIERS) {
      if (count >= tier.n && stored < tier.n) {
        await ml(`/subscribers/${s.id}/groups/${groupIds[tier.n]}`, { method: 'POST' });
        granted[tier.n]++;
      }
    }
    await ml(`/subscribers/${s.id}`, {
      method: 'PUT',
      body: JSON.stringify({ fields: { [FIELD_KEY]: count } }),
    });
    updated++;
  }

  const referrers = [...counts.values()].filter((c) => c > 0).length;
  console.log(
    `Active subscribers: ${subs.length}. People with referrals: ${referrers}. ` +
      `Counts updated: ${updated}. New rewards: 1 friend ${granted[1]}, 3 friends ${granted[3]}, 10 friends ${granted[10]}.`
  );
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
