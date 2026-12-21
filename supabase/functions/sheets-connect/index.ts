/* SE Budget — sheets-connect
   ---------------------------------------------------------------
   Takes the one-time authorization code the browser got from Google
   Identity Services, exchanges it for tokens, creates a fresh Google
   Sheet for this user, and stores the refresh token server-side (never
   sent back to the browser). The spreadsheet's own id and the refresh
   token live in sheets_links, reachable only by the service role; the
   spreadsheet's URL — not a secret — is written to settings, which the
   app already reads normally.

   redirect_uri is the literal string "postmessage": that's what Google's
   token endpoint expects for a code obtained via Google Identity Services'
   browser-side popup flow (initCodeClient), where no real redirect happens.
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

  let code = '';
  try {
    const body = await req.json();
    code = body?.code || '';
  } catch { /* fall through to the empty-code check below */ }
  if (!code) {
    return Response.json({ ok: false, message: 'Missing authorization code' }, { status: 400, headers: cors });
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

  try {
    // 1. Exchange the code for tokens.
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: Deno.env.get('GOOGLE_CLIENT_ID')!,
        client_secret: Deno.env.get('GOOGLE_CLIENT_SECRET')!,
        redirect_uri: 'postmessage',
        grant_type: 'authorization_code',
      }),
    });
    const tok = await tokenRes.json();
    if (!tokenRes.ok || !tok.access_token) {
      console.error('sheets-connect token exchange failed', tok);
      return Response.json({ ok: false, message: 'Google did not grant access. Please try connecting again.' }, { status: 400, headers: cors });
    }
    if (!tok.refresh_token) {
      // Happens if Google has already issued one before and consent wasn't
      // forced this time — the client should request prompt: 'consent' so
      // this never silently leaves sync broken after the first hour.
      return Response.json({ ok: false, message: 'Google did not return a long-lived token. Please disconnect any previous access at myaccount.google.com/permissions and try again.' }, { status: 400, headers: cors });
    }

    // 2. Create a fresh spreadsheet for this account.
    const title = 'SE Budget backup — ' + (user.email || user.id);
    const createRes = await fetch('https://sheets.googleapis.com/v4/spreadsheets', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + tok.access_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        properties: { title },
        sheets: [{ properties: { title: 'Entries' } }],
      }),
    });
    const sheet = await createRes.json();
    if (!createRes.ok || !sheet.spreadsheetId) {
      console.error('sheets-connect spreadsheet create failed', sheet);
      return Response.json({ ok: false, message: 'Could not create the Google Sheet.' }, { status: 500, headers: cors });
    }

    // 3. Header row.
    await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheet.spreadsheetId}/values/Entries!A1:E1?valueInputOption=RAW`,
      {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + tok.access_token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: [['Date', 'Type', 'Category', 'Amount (€)', 'Payment method']] }),
      },
    );

    const spreadsheetUrl = `https://docs.google.com/spreadsheets/d/${sheet.spreadsheetId}/edit`;

    // 4. Store the refresh token (service role only) and the public-safe URL.
    const { error: linkErr } = await admin.from('sheets_links').upsert({
      user_id: user.id,
      spreadsheet_id: sheet.spreadsheetId,
      refresh_token: tok.refresh_token,
    }, { onConflict: 'user_id' });
    if (linkErr) throw linkErr;

    await admin.from('settings').update({
      sheets_spreadsheet_url: spreadsheetUrl,
      sheets_connected_at: new Date().toISOString(),
    }).eq('user_id', user.id);

    return Response.json({ ok: true, url: spreadsheetUrl }, { headers: cors });
  } catch (err) {
    console.error('sheets-connect error', err);
    return Response.json({ ok: false, message: 'Something went wrong connecting Google Sheets.' }, { status: 500, headers: cors });
  }
});
