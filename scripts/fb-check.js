/**
 * Checks the Facebook settings in .env without printing secret values.
 *   npm run fb:check
 */
require('dotenv').config();

const GRAPH = 'https://graph.facebook.com/v25.0';
const token = process.env.FB_PAGE_ACCESS_TOKEN || '';
const headers = { Authorization: `Bearer ${token}` };

function report(ok, label, detail = '') {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${detail ? ` - ${detail}` : ''}`);
  return ok;
}

async function main() {
  let allOk = true;
  const present = (name) => report(Boolean(process.env[name]), `${name} is set`);
  for (const name of ['FB_PAGE_ACCESS_TOKEN', 'FB_PAGE_ID', 'FB_VERIFY_TOKEN', 'FB_APP_SECRET']) {
    allOk = present(name) && allOk;
  }
  if (!token) process.exit(1);

  const meRes = await fetch(`${GRAPH}/me?fields=id,name`, { headers });
  const me = await meRes.json();
  if (me.error) {
    report(false, 'Page token is valid', me.error.message);
    process.exit(1);
  }
  report(true, 'Page token is valid', `Page "${me.name}" (${me.id})`);
  allOk = report(me.id === process.env.FB_PAGE_ID, 'FB_PAGE_ID matches the token') && allOk;

  const dbgRes = await fetch(`${GRAPH}/debug_token?input_token=${encodeURIComponent(token)}`, { headers });
  const dbg = ((await dbgRes.json()).data) || {};
  allOk = report(dbg.type === 'PAGE', 'Token type', dbg.type) && allOk;
  allOk = report(
    dbg.expires_at === 0,
    'Token does not expire',
    dbg.expires_at ? `expires ${new Date(dbg.expires_at * 1000).toISOString()}` : 'expires_at = 0'
  ) && allOk;
  allOk = report(
    (dbg.scopes || []).includes('pages_messaging'),
    'Has the pages_messaging permission',
    (dbg.scopes || []).join(', ')
  ) && allOk;

  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  console.error('FAIL', err.message);
  process.exit(1);
});
