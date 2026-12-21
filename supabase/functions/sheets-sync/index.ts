/* SE Budget — sheets-sync
   ---------------------------------------------------------------
   Rewrites the connected Google Sheet so it matches this account's
   entries exactly. A full rewrite (clear the data rows, write them all
   back) rather than an incremental append, since it has to stay correct
   through edits and deletes too, not just new entries — and a personal
   finance app's entry count is small enough that this is cheap.

   Silently does nothing if the caller has no sheets_links row — this is
   called opportunistically after every regular sync, whether or not
   Google Sheets is connected, so "not connected" is an expected, quiet
   outcome rather than an error.
   --------------------------------------------------------------- */

import { createClient } from 'jsr:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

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

  const { data: link } = await admin.from('sheets_links').select('*').eq('user_id', user.id).maybeSingle();
  if (!link) {
    return Response.json({ ok: true, connected: false }, { headers: cors });
  }

  try {
    // 1. A fresh access token — the one from connect time is long expired.
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: link.refresh_token,
        client_id: Deno.env.get('GOOGLE_CLIENT_ID')!,
        client_secret: Deno.env.get('GOOGLE_CLIENT_SECRET')!,
        grant_type: 'refresh_token',
      }),
    });
    const tok = await tokenRes.json();
    if (!tokenRes.ok || !tok.access_token) {
      // Most likely the user revoked access from their Google account directly.
      // Treat the connection as gone rather than failing forever.
      await admin.from('sheets_links').delete().eq('user_id', user.id);
      await admin.from('settings').update({ sheets_spreadsheet_url: null, sheets_connected_at: null }).eq('user_id', user.id);
      return Response.json({ ok: false, connected: false, message: 'Google Sheets access was revoked — reconnect to resume syncing.' }, { headers: cors });
    }

    // 2. This account's current entries.
    const { data: entries, error: entriesErr } = await admin
      .from('entries')
      .select('type, category, amount, pay_method, occurred_at')
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .order('occurred_at', { ascending: true });
    if (entriesErr) throw entriesErr;

    const rows = (entries ?? []).map(e => [
      new Date(e.occurred_at).toISOString().slice(0, 10),
      e.type,
      e.category,
      Number(e.amount),
      e.pay_method || '',
    ]);

    const sheetId = link.spreadsheet_id;
    const base = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values`;
    const headers = { 'Authorization': 'Bearer ' + tok.access_token, 'Content-Type': 'application/json' };

    // 3. Clear old data rows (keep the header), then write the current set.
    await fetch(`${base}/Entries!A2:Z1000000:clear`, { method: 'POST', headers, body: '{}' });
    if (rows.length) {
      await fetch(`${base}/Entries!A2?valueInputOption=RAW`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ values: rows }),
      });
    }

    await admin.from('sheets_links').update({ last_synced_at: new Date().toISOString() }).eq('user_id', user.id);

    return Response.json({ ok: true, connected: true, rows: rows.length }, { headers: cors });
  } catch (err) {
    console.error('sheets-sync error', err);
    return Response.json({ ok: false, message: 'Could not sync to Google Sheets.' }, { status: 500, headers: cors });
  }
});
