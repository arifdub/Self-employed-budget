/* SE Budget — sheets-disconnect
   ---------------------------------------------------------------
   Forgets this account's Google Sheets connection: best-effort revokes
   the refresh token with Google, then removes the stored link and clears
   the (non-secret) spreadsheet URL from settings. The spreadsheet itself
   is left alone in the user's own Google Drive — disconnecting stops
   syncing, it doesn't delete anything they already have there.
   --------------------------------------------------------------- */

import { createClient } from 'jsr:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') {
    return Response.json({ ok: false, message: 'Method not allowed' }, { status: 405, headers: cors });
  }

  const auth = req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) {
    return Response.json({ ok: false, message: 'Not signed in' }, { status: 401, headers: cors });
  }

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );

  const { data: userData, error: userErr } = await admin.auth.getUser(auth.replace('Bearer ', ''));
  if (userErr || !userData?.user) {
    return Response.json({ ok: false, message: 'Not signed in' }, { status: 401, headers: cors });
  }
  const user = userData.user;

  const { data: link } = await admin.from('sheets_links').select('refresh_token').eq('user_id', user.id).maybeSingle();
  if (link?.refresh_token) {
    try {
      await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: link.refresh_token }),
      });
    } catch { /* best effort — still remove our own record either way */ }
  }

  await admin.from('sheets_links').delete().eq('user_id', user.id);
  await admin.from('settings').update({ sheets_spreadsheet_url: null, sheets_connected_at: null }).eq('user_id', user.id);

  return Response.json({ ok: true }, { headers: cors });
});
