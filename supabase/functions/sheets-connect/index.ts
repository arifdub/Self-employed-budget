/* SE Budget — sheets-connect
   ---------------------------------------------------------------
   Takes the one-time authorization code the browser got from Google
   Identity Services, exchanges it for tokens, creates a fresh Google
   Sheet for this user — three clean data tables (Income, Business
   Expenses, Home Expenses) plus a formatted Dashboard tab with live KPI
   formulas and charts — and stores the refresh token server-side (never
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

/* ---------- shared Sheets-formatting helpers (duplicated in sheets-sync,
   since each edge function here is deployed as one standalone file) ---------- */

const TAB_NAMES = ['Dashboard', 'Income', 'Business Expenses', 'Home Expenses'];

function hexToRgb(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  return { red: ((n >> 16) & 255) / 255, green: ((n >> 8) & 255) / 255, blue: (n & 255) / 255 };
}

const COLORS = {
  navy: hexToRgb('#1A2340'),
  white: hexToRgb('#FFFFFF'),
  lightGrey: hexToRgb('#F3EEFF'),
  grey: hexToRgb('#6B6480'),
  income: hexToRgb('#10B981'),
  business: hexToRgb('#F43F5E'),
  home: hexToRgb('#3B82F6'),
  net: hexToRgb('#8B5CF6'),
  disposable: hexToRgb('#F59E0B'),
  purple: hexToRgb('#6D28D9'),
};

async function sheetsFetch(url: string, accessToken: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { 'Authorization': 'Bearer ' + accessToken, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Sheets API error: ' + JSON.stringify(data));
  return data;
}

/* Creates the Income / Business Expenses / Home Expenses / Dashboard tabs
   (whichever don't already exist), formats them, and adds the Dashboard's
   KPI formulas and two charts — once, ever. If the Dashboard tab already
   has a chart on it, this does nothing at all, so calling it again later
   (sheets-sync calls it too, to upgrade an older connection in place) is
   always safe. */
/* One breakdown block = a category->total table (fed by a live QUERY
   formula, so it stays correct without any code rewriting it) plus a pie
   chart of that table. Three of these get stacked in columns H:I of the
   Dashboard, one each for Income, Business Expenses and Home Expenses. */
function breakdownBlock(dashId: number, sourceTab: string, label: string,
  rowTitle: number, rowHeader: number, rowDataStart: number, rowDataEnd: number) {
  const ref = sourceTab.includes(' ') ? `'${sourceTab}'` : sourceTab;
  const valueData = [
    { range: `Dashboard!H${rowTitle + 1}`, values: [[label + ' by category']] },
    { range: `Dashboard!H${rowHeader + 1}:I${rowHeader + 1}`, values: [['Category', 'Amount (€)']] },
    { range: `Dashboard!H${rowDataStart + 1}`, values: [[
      `=QUERY(${ref}!A2:D,"select B, sum(C) where B is not null group by B order by sum(C) desc label sum(C) ''",0)`,
    ]] },
  ];
  const formatRequests = [
    { repeatCell: {
        range: { sheetId: dashId, startRowIndex: rowTitle, endRowIndex: rowTitle + 1, startColumnIndex: 7, endColumnIndex: 9 },
        cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 13, foregroundColor: COLORS.grey } } },
        fields: 'userEnteredFormat.textFormat',
    } },
    { repeatCell: {
        range: { sheetId: dashId, startRowIndex: rowHeader, endRowIndex: rowHeader + 1, startColumnIndex: 7, endColumnIndex: 9 },
        cell: { userEnteredFormat: { backgroundColor: COLORS.lightGrey, textFormat: { bold: true, fontSize: 10, foregroundColor: COLORS.grey } } },
        fields: 'userEnteredFormat(backgroundColor,textFormat)',
    } },
    { repeatCell: {
        range: { sheetId: dashId, startRowIndex: rowDataStart, endRowIndex: rowDataEnd, startColumnIndex: 8, endColumnIndex: 9 },
        cell: { userEnteredFormat: { numberFormat: { type: 'CURRENCY', pattern: '€#,##0.00' } } },
        fields: 'userEnteredFormat.numberFormat',
    } },
  ];
  const chart = { addChart: { chart: {
      spec: {
        title: label + ' by Category',
        pieChart: {
          legendPosition: 'RIGHT_LEGEND',
          domain: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: rowDataStart, endRowIndex: rowDataEnd, startColumnIndex: 7, endColumnIndex: 8 }] } },
          series: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: rowDataStart, endRowIndex: rowDataEnd, startColumnIndex: 8, endColumnIndex: 9 }] } },
        },
      },
      position: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: rowTitle, columnIndex: 10 }, widthPixels: 420, heightPixels: 280 } },
  } } };
  return { valueData, formatRequests, chart };
}

async function ensureDashboardAndTabs(spreadsheetId: string, accessToken: string) {
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}`;

  const meta = await sheetsFetch(`${base}?fields=sheets.properties,sheets.charts`, accessToken);
  const existing: Record<string, any> = {};
  for (const s of meta.sheets || []) existing[s.properties.title] = s;

  // The old pre-redesign tab, now fully superseded by Income / Business
  // Expenses / Home Expenses — delete it once it's no longer needed, rather
  // than leaving a stale, confusing leftover around forever.
  if (existing['Entries']) {
    await sheetsFetch(`${base}:batchUpdate`, accessToken, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ deleteSheet: { sheetId: existing['Entries'].properties.sheetId } }] }),
    });
    delete existing['Entries'];
  }

  const dashCharts = (existing['Dashboard'] && existing['Dashboard'].charts) || [];
  const chartTitle = (c: any) => c?.spec?.title;
  const hasBaseCharts = dashCharts.some((c: any) => chartTitle(c) === 'Totals Overview');
  const hasBreakdownCharts = dashCharts.some((c: any) => chartTitle(c) === 'Income by Category');
  if (hasBaseCharts && hasBreakdownCharts) return; // fully set up already

  const missing = TAB_NAMES.filter(t => !existing[t]);
  const sheetIds: Record<string, number> = {};
  for (const t of TAB_NAMES) if (existing[t]) sheetIds[t] = existing[t].properties.sheetId;

  if (missing.length) {
    const addRes = await sheetsFetch(`${base}:batchUpdate`, accessToken, {
      method: 'POST',
      body: JSON.stringify({ requests: missing.map(title => ({ addSheet: { properties: { title } } })) }),
    });
    (addRes.replies || []).forEach((r: any, i: number) => { sheetIds[missing[i]] = r.addSheet.properties.sheetId; });
  }

  const dashId = sheetIds['Dashboard'], incId = sheetIds['Income'];
  const bizId = sheetIds['Business Expenses'], homeId = sheetIds['Home Expenses'];

  const incomeBreakdown = breakdownBlock(dashId, 'Income', 'Income', 2, 3, 4, 29);
  const bizBreakdown = breakdownBlock(dashId, 'Business Expenses', 'Business Expenses', 31, 32, 33, 58);
  const homeBreakdown = breakdownBlock(dashId, 'Home Expenses', 'Home Expenses', 60, 61, 62, 87);

  const valueData: any[] = [];
  if (!hasBaseCharts) {
    valueData.push(
      { range: 'Income!A1:D1', values: [['Date', 'Category', 'Amount (€)', 'Payment method']] },
      { range: "'Business Expenses'!A1:D1", values: [['Date', 'Category', 'Amount (€)', 'Payment method']] },
      { range: "'Home Expenses'!A1:D1", values: [['Date', 'Category', 'Amount (€)', 'Payment method']] },
      { range: 'Dashboard!A1', values: [['📊 SE Budget — Dashboard']] },
      { range: 'Dashboard!A2', values: [['Live summary — updates automatically whenever SE Budget syncs']] },
      { range: 'Dashboard!A4:E4', values: [['Total Income', 'Business Costs', 'Home Costs', 'Net Income', 'Disposable Income']] },
      { range: 'Dashboard!A5:E5', values: [[
        '=SUM(Income!C2:C)',
        "=SUM('Business Expenses'!C2:C)",
        "=SUM('Home Expenses'!C2:C)",
        '=A5-B5',
        '=D5-C5',
      ]] },
    );
  }
  if (!hasBreakdownCharts) {
    valueData.push(...incomeBreakdown.valueData, ...bizBreakdown.valueData, ...homeBreakdown.valueData);
  }
  if (valueData.length) {
    await sheetsFetch(`${base}/values:batchUpdate`, accessToken, {
      method: 'POST',
      body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: valueData }),
    });
  }

  const dataTabFormatting = (sheetId: number) => ([
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 4 },
        cell: { userEnteredFormat: {
          backgroundColor: COLORS.navy,
          textFormat: { bold: true, foregroundColor: COLORS.white, fontSize: 11 },
          horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE',
        } },
        fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)',
    } },
    { updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
        fields: 'gridProperties.frozenRowCount',
    } },
    { repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: 2000, startColumnIndex: 0, endColumnIndex: 1 },
        cell: { userEnteredFormat: { numberFormat: { type: 'DATE', pattern: 'dd mmm yyyy' } } },
        fields: 'userEnteredFormat.numberFormat',
    } },
    { repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: 2000, startColumnIndex: 2, endColumnIndex: 3 },
        cell: { userEnteredFormat: { numberFormat: { type: 'CURRENCY', pattern: '€#,##0.00' } } },
        fields: 'userEnteredFormat.numberFormat',
    } },
    { addBanding: {
        bandedRange: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 2000, startColumnIndex: 0, endColumnIndex: 4 },
          rowProperties: { headerColor: COLORS.navy, firstBandColor: COLORS.white, secondBandColor: COLORS.lightGrey },
        },
    } },
    { updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: 0, endIndex: 1 }, properties: { pixelSize: 110 }, fields: 'pixelSize' } },
    { updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: 1, endIndex: 2 }, properties: { pixelSize: 170 }, fields: 'pixelSize' } },
    { updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: 2, endIndex: 3 }, properties: { pixelSize: 110 }, fields: 'pixelSize' } },
    { updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: 3, endIndex: 4 }, properties: { pixelSize: 140 }, fields: 'pixelSize' } },
  ]);
  const tabColor = (sheetId: number, color: any) => ({ updateSheetProperties: { properties: { sheetId, tabColor: color }, fields: 'tabColor' } });
  const fg = (row0: number, row1: number, col0: number, col1: number, color: any) => ({
    repeatCell: {
      range: { sheetId: dashId, startRowIndex: row0, endRowIndex: row1, startColumnIndex: col0, endColumnIndex: col1 },
      cell: { userEnteredFormat: { textFormat: { foregroundColor: color } } },
      fields: 'userEnteredFormat.textFormat.foregroundColor',
    },
  });

  const requests: any[] = [];

  if (!hasBaseCharts) {
    requests.push(
      ...dataTabFormatting(incId), tabColor(incId, COLORS.income),
      ...dataTabFormatting(bizId), tabColor(bizId, COLORS.business),
      ...dataTabFormatting(homeId), tabColor(homeId, COLORS.home),

      { updateSheetProperties: { properties: { sheetId: dashId, index: 0 }, fields: 'index' } },
      { mergeCells: { range: { sheetId: dashId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 6 }, mergeType: 'MERGE_ALL' } },
      { mergeCells: { range: { sheetId: dashId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 6 }, mergeType: 'MERGE_ALL' } },
      { repeatCell: {
          range: { sheetId: dashId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 6 },
          cell: { userEnteredFormat: {
            backgroundColor: COLORS.purple,
            textFormat: { bold: true, foregroundColor: COLORS.white, fontSize: 20 },
            horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE',
          } },
          fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)',
      } },
      { repeatCell: {
          range: { sheetId: dashId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 6 },
          cell: { userEnteredFormat: {
            backgroundColor: COLORS.lightGrey,
            textFormat: { italic: true, foregroundColor: COLORS.grey, fontSize: 10 },
            horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE',
          } },
          fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)',
      } },
      { updateDimensionProperties: { range: { sheetId: dashId, dimension: 'ROWS', startIndex: 0, endIndex: 1 }, properties: { pixelSize: 44 }, fields: 'pixelSize' } },
      { repeatCell: {
          range: { sheetId: dashId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 5 },
          cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 11, foregroundColor: COLORS.grey }, horizontalAlignment: 'CENTER' } },
          fields: 'userEnteredFormat(textFormat,horizontalAlignment)',
      } },
      { repeatCell: {
          range: { sheetId: dashId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 0, endColumnIndex: 5 },
          cell: { userEnteredFormat: { numberFormat: { type: 'CURRENCY', pattern: '€#,##0.00' }, textFormat: { bold: true, fontSize: 18 }, horizontalAlignment: 'CENTER' } },
          fields: 'userEnteredFormat(numberFormat,textFormat,horizontalAlignment)',
      } },
      fg(4, 5, 0, 1, COLORS.income), fg(4, 5, 1, 2, COLORS.business), fg(4, 5, 2, 3, COLORS.home),
      fg(4, 5, 3, 4, COLORS.net), fg(4, 5, 4, 5, COLORS.disposable),
      { updateDimensionProperties: { range: { sheetId: dashId, dimension: 'COLUMNS', startIndex: 0, endIndex: 6 }, properties: { pixelSize: 150 }, fields: 'pixelSize' } },

      { addChart: { chart: {
          spec: {
            title: 'Totals Overview',
            basicChart: {
              chartType: 'COLUMN', legendPosition: 'NO_LEGEND',
              domains: [{ domain: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 5 }] } } }],
              series: [{ series: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 0, endColumnIndex: 5 }] } }, targetAxis: 'LEFT_AXIS' }],
            },
          },
          position: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: 6, columnIndex: 0 }, widthPixels: 480, heightPixels: 300 } },
      } } },
      { addChart: { chart: {
          spec: {
            title: 'Expense Split',
            pieChart: {
              legendPosition: 'RIGHT_LEGEND',
              domain: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 1, endColumnIndex: 3 }] } },
              series: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 1, endColumnIndex: 3 }] } },
            },
          },
          position: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: 24, columnIndex: 0 }, widthPixels: 480, heightPixels: 300 } },
      } } },
    );
  }

  if (!hasBreakdownCharts) {
    requests.push(
      { updateDimensionProperties: { range: { sheetId: dashId, dimension: 'COLUMNS', startIndex: 7, endIndex: 8 }, properties: { pixelSize: 170 }, fields: 'pixelSize' } },
      { updateDimensionProperties: { range: { sheetId: dashId, dimension: 'COLUMNS', startIndex: 8, endIndex: 9 }, properties: { pixelSize: 120 }, fields: 'pixelSize' } },
      ...incomeBreakdown.formatRequests, incomeBreakdown.chart,
      ...bizBreakdown.formatRequests, bizBreakdown.chart,
      ...homeBreakdown.formatRequests, homeBreakdown.chart,
    );
  }

  if (requests.length) {
    await sheetsFetch(`${base}:batchUpdate`, accessToken, { method: 'POST', body: JSON.stringify({ requests }) });
  }
}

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

    // 2. Create a fresh spreadsheet, with the four tabs right from the start.
    const title = 'SE Budget — ' + (user.email || user.id);
    const createRes = await fetch('https://sheets.googleapis.com/v4/spreadsheets', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + tok.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        properties: { title },
        sheets: TAB_NAMES.map(t => ({ properties: { title: t } })),
      }),
    });
    const sheet = await createRes.json();
    if (!createRes.ok || !sheet.spreadsheetId) {
      console.error('sheets-connect spreadsheet create failed', sheet);
      return Response.json({ ok: false, message: 'Could not create the Google Sheet.' }, { status: 500, headers: cors });
    }

    // 3. Header rows, KPI formulas, formatting and charts.
    await ensureDashboardAndTabs(sheet.spreadsheetId, tok.access_token);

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
