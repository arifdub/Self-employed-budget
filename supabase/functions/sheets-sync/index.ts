/* SE Budget — sheets-sync
   ---------------------------------------------------------------
   Rewrites the connected Google Sheet so it matches this account's
   entries exactly — one tab each for Income, Business Expenses and Home
   Expenses, plus a Dashboard tab with KPI formulas and charts. A full
   rewrite (clear each tab's data rows, write them all back) rather than
   an incremental append, since it has to stay correct through edits and
   deletes too, not just new entries — and a personal finance app's
   entry count is small enough that this is cheap.

   An older connection is upgraded in place: ensureDashboardAndTabs replaces
   a Dashboard whose layout is out of date and removes superseded tabs.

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

/* ---------- shared Sheets-formatting helpers (duplicated in sheets-connect,
   since each edge function here is deployed as one standalone file) ---------- */

const DATA_TABS = ['Income', 'Business Expenses', 'Home Expenses'];
const TAB_NAMES = ['Dashboard', ...DATA_TABS];

// Bump the version to make every connected sheet rebuild its Dashboard.
const LAYOUT_VERSION = 'v4';

function hexToRgb(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  return { red: ((n >> 16) & 255) / 255, green: ((n >> 8) & 255) / 255, blue: (n & 255) / 255 };
}

async function sheetsFetch(url: string, accessToken: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { 'Authorization': 'Bearer ' + accessToken, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Sheets API error: ' + JSON.stringify(data));
  return data;
}

function dataTabRequests(sheetId: number, tabColor: string) {
  const width = (col: number, pixelSize: number) => ({ updateDimensionProperties: {
    range: { sheetId, dimension: 'COLUMNS', startIndex: col, endIndex: col + 1 }, properties: { pixelSize }, fields: 'pixelSize',
  } });
  const numberFormat = (col: number, type: string, pattern: string) => ({ repeatCell: {
    range: { sheetId, startRowIndex: 1, startColumnIndex: col, endColumnIndex: col + 1 },
    cell: { userEnteredFormat: { numberFormat: { type, pattern } } },
    fields: 'userEnteredFormat.numberFormat',
  } });
  return [
    { updateCells: {
      start: { sheetId, rowIndex: 0, columnIndex: 0 },
      rows: [{ values: ['Date', 'Category', 'Amount (€)', 'Payment method'].map(t => ({
        userEnteredValue: { stringValue: t },
        userEnteredFormat: {
          backgroundColor: hexToRgb('#1A2340'),
          textFormat: { bold: true, foregroundColor: hexToRgb('#FFFFFF'), fontSize: 11 },
          horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE',
        },
      })) }],
      fields: 'userEnteredValue,userEnteredFormat',
    } },
    { updateSheetProperties: {
      properties: { sheetId, tabColor: hexToRgb(tabColor), gridProperties: { frozenRowCount: 1 } },
      fields: 'tabColor,gridProperties.frozenRowCount',
    } },
    numberFormat(0, 'DATE', 'dd mmm yyyy'),
    numberFormat(2, 'CURRENCY', '€#,##0.00'),
    { addBanding: { bandedRange: {
      range: { sheetId, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: 4 },
      rowProperties: { headerColor: hexToRgb('#1A2340'), firstBandColor: hexToRgb('#FFFFFF'), secondBandColor: hexToRgb('#F3EEFF') },
    } } },
    width(0, 110), width(1, 170), width(2, 110), width(3, 140),
  ];
}

/* The whole Dashboard tab as one list of requests. Every range is A1 text,
   so the layout can be read straight off the grid. categoryCounts is how
   many rows each category table needs: [income, business, home]. */
function dashboardRequests(sheetId: number, categoryCounts: number[], signature: string) {
  const NAVY = '#14213D', WHITE = '#FFFFFF', TEXT = '#172033';
  const EURO = { type: 'CURRENCY', pattern: '€#,##0.00' };
  const counts = categoryCounts.map(n => Math.max(n, 1));
  const footerRow = Math.max(41, 28 + Math.max(...counts) + 2);
  const requests: any[] = [];

  const grid = (a1: string) => {
    const [from, to = from] = a1.split(':');
    const cell = (ref: string) => ({ col: ref.charCodeAt(0) - 65, row: Number(ref.slice(1)) - 1 });
    const a = cell(from), b = cell(to);
    return { sheetId, startRowIndex: a.row, endRowIndex: b.row + 1, startColumnIndex: a.col, endColumnIndex: b.col + 1 };
  };
  const put = (a1: string, value: string) => requests.push({ updateCells: {
    range: grid(a1),
    rows: [{ values: [{ userEnteredValue: value.startsWith('=') ? { formulaValue: value } : { stringValue: value } }] }],
    fields: 'userEnteredValue',
  } });
  const merge = (a1: string) => requests.push({ mergeCells: { range: grid(a1), mergeType: 'MERGE_ALL' } });
  const style = (a1: string, o: { bg?: string; color?: string; size?: number; bold?: boolean; align?: string; number?: any }) => {
    const format: any = {
      textFormat: { fontFamily: 'Arial', foregroundColor: hexToRgb(o.color || TEXT), fontSize: o.size || 10, bold: !!o.bold },
      verticalAlignment: 'MIDDLE',
    };
    if (o.bg) format.backgroundColor = hexToRgb(o.bg);
    if (o.align) format.horizontalAlignment = o.align;
    if (o.number) format.numberFormat = o.number;
    requests.push({ repeatCell: {
      range: grid(a1), cell: { userEnteredFormat: format }, fields: `userEnteredFormat(${Object.keys(format).join(',')})`,
    } });
  };
  const size = (dimension: string, endIndex: number, pixelSize: number) => requests.push({ updateDimensionProperties: {
    range: { sheetId, dimension, startIndex: 0, endIndex }, properties: { pixelSize }, fields: 'pixelSize',
  } });

  requests.push({ addSheet: { properties: {
    sheetId, title: 'Dashboard', index: 0, tabColor: hexToRgb(NAVY),
    gridProperties: { rowCount: footerRow + 20, columnCount: 26, frozenRowCount: 3, hideGridlines: true },
  } } });
  size('COLUMNS', 15, 85);
  size('ROWS', footerRow + 1, 25);
  style(`A1:O${footerRow + 1}`, { bg: '#F1F5F9' });

  merge('A1:O2');
  put('A1', 'SE Budget  |  Financial Overview');
  style('A1:O2', { bg: NAVY, color: WHITE, size: 23, bold: true, align: 'CENTER' });
  merge('A3:O3');
  put('A3', 'PERSONAL & BUSINESS FINANCE  •  LIVE SUMMARY');
  style('A3:O3', { color: '#64748B', align: 'CENTER' });

  for (const [first, last, title, formula, bg, color] of [
    ['A', 'C', 'TOTAL INCOME', '=SUM(Income!C2:C)', '#DCFCE7', '#15803D'],
    ['D', 'F', 'BUSINESS COSTS', "=SUM('Business Expenses'!C2:C)", '#FFE4E6', '#BE123C'],
    ['G', 'I', 'HOME COSTS', "=SUM('Home Expenses'!C2:C)", '#DBEAFE', '#1D4ED8'],
    ['J', 'L', 'NET INCOME', '=A6-D6', '#EDE9FE', '#6D28D9'],
    ['M', 'O', 'DISPOSABLE INCOME', '=J6-G6', '#FEF3C7', '#B45309'],
  ]) {
    merge(`${first}5:${last}5`);
    put(`${first}5`, title);
    style(`${first}5:${last}5`, { bg, color, bold: true, align: 'CENTER' });
    merge(`${first}6:${last}8`);
    put(`${first}6`, formula);
    style(`${first}6:${last}8`, { bg, color, size: 24, bold: true, align: 'CENTER', number: EURO });
  }

  for (const [first, last, title, formula] of [
    ['A', 'E', 'BUSINESS PROFIT MARGIN', '=IFERROR(J6/A6,0)'],
    ['F', 'J', 'TOTAL EXPENSE RATIO', '=IFERROR((D6+G6)/A6,0)'],
    ['K', 'O', 'DISPOSABLE INCOME RATIO', '=IFERROR(M6/A6,0)'],
  ]) {
    merge(`${first}10:${last}10`);
    put(`${first}10`, title);
    style(`${first}10:${last}10`, { bg: NAVY, color: WHITE, bold: true, align: 'CENTER' });
    merge(`${first}11:${last}12`);
    put(`${first}11`, formula);
    style(`${first}11:${last}12`, { bg: WHITE, size: 22, bold: true, align: 'CENTER', number: { type: 'PERCENT', pattern: '0.0%' } });
  }

  // Hidden helper columns: Q:R feed two charts, T:Y hold each category list.
  ([['Category', 'Amount'], ['Income', '=A6'], ['Business', '=D6'], ['Home', '=G6'], ['Net income', '=J6'], ['Disposable', '=M6']])
    .forEach(([label, value], i) => { put(`Q${i + 1}`, label); put(`R${i + 1}`, value); });
  style('R2:R6', { number: { type: 'CURRENCY', pattern: '€#,##0' } });
  put('Q10', 'Business'); put('R10', '=D6');
  put('Q11', 'Home'); put('R11', '=G6');
  put('Z1', signature);

  ([
    ['A', 'B', 'C', 'D', 'T', 'U', 'INCOME BY CATEGORY', 'Income', '#047857'],
    ['F', 'G', 'H', 'I', 'V', 'W', 'BUSINESS EXPENSES', 'Business Expenses', '#1D4ED8'],
    ['K', 'L', 'M', 'N', 'X', 'Y', 'HOME EXPENSES', 'Home Expenses', '#B45309'],
  ]).forEach(([name, nameEnd, amount, share, srcName, srcAmount, title, tab, color], t) => {
    const total = 28 + counts[t];
    put(`${srcName}1`, `=IFERROR(QUERY('${tab}'!A2:D,"select B, sum(C) where B is not null group by B order by sum(C) desc label sum(C) ''",0),"")`);

    merge(`${name}26:${share}26`);
    put(`${name}26`, title);
    style(`${name}26:${share}26`, { bg: color, color: WHITE, bold: true });
    put(`${name}27`, 'Category'); put(`${amount}27`, 'Amount'); put(`${share}27`, 'Share');
    style(`${name}27:${nameEnd}27`, { bg: '#E2E8F0', bold: true });
    style(`${amount}27:${share}27`, { bg: '#E2E8F0', bold: true, align: 'RIGHT' });

    for (let i = 0; i < counts[t]; i++) {
      const row = 28 + i, bg = i % 2 === 0 ? WHITE : '#F8FAFC';
      merge(`${name}${row}:${nameEnd}${row}`);
      put(`${name}${row}`, `=${srcName}${i + 1}&""`);
      put(`${amount}${row}`, `=N(${srcAmount}${i + 1})`);
      put(`${share}${row}`, `=IFERROR(${amount}${row}/${amount}${total},0)`);
      style(`${name}${row}:${nameEnd}${row}`, { bg });
      style(`${amount}${row}`, { bg, number: EURO });
      style(`${share}${row}`, { bg, number: { type: 'PERCENT', pattern: '0.0%' } });
    }

    merge(`${name}${total}:${nameEnd}${total}`);
    put(`${name}${total}`, 'TOTAL');
    put(`${amount}${total}`, `=SUM(${amount}28:${amount}${total - 1})`);
    put(`${share}${total}`, `=SUM(${share}28:${share}${total - 1})`);
    style(`${name}${total}:${nameEnd}${total}`, { bg: color, color: WHITE, bold: true });
    style(`${amount}${total}`, { bg: color, color: WHITE, bold: true, number: EURO });
    style(`${share}${total}`, { bg: color, color: WHITE, bold: true, number: { type: 'PERCENT', pattern: '0%' } });
  });

  merge(`A${footerRow}:O${footerRow}`);
  put(`A${footerRow}`, 'SE BUDGET  •  LIVE FINANCIAL REPORT');
  style(`A${footerRow}:O${footerRow}`, { bg: NAVY, color: WHITE, align: 'CENTER' });

  const source = (a1: string) => ({ sourceRange: { sources: [grid(a1)] } });
  const chart = (title: string, columnIndex: number, spec: any) => requests.push({ addChart: { chart: {
    spec: {
      title, fontName: 'Arial', backgroundColor: hexToRgb(WHITE),
      titleTextFormat: { fontFamily: 'Arial', fontSize: 15, bold: true, foregroundColor: hexToRgb(NAVY) },
      // The helper columns are hidden, and charts skip hidden cells by default.
      hiddenDimensionStrategy: 'SHOW_ALL',
      ...spec,
    },
    position: { overlayPosition: { anchorCell: { sheetId, rowIndex: 13, columnIndex }, widthPixels: 415, heightPixels: 285 } },
  } } });
  const donut = (names: string, amounts: string) => ({ pieChart: {
    legendPosition: 'RIGHT_LEGEND', pieHole: 0.65, domain: source(names), series: source(amounts),
  } });
  chart('Financial Overview', 0, { basicChart: {
    chartType: 'COLUMN', legendPosition: 'NO_LEGEND', headerCount: 1,
    domains: [{ domain: source('Q1:Q6') }],
    series: [{ series: source('R1:R6'), targetAxis: 'LEFT_AXIS', color: hexToRgb('#10B981') }],
  } });
  chart('Income Sources', 5, donut(`T1:T${counts[0]}`, `U1:U${counts[0]}`));
  chart('Expense Distribution', 10, donut('Q10:Q11', 'R10:R11'));

  requests.push({ updateDimensionProperties: {
    range: { sheetId, dimension: 'COLUMNS', startIndex: 15, endIndex: 26 }, properties: { hiddenByUser: true }, fields: 'hiddenByUser',
  } });
  return requests;
}

/* Makes sure the data tabs exist and the Dashboard matches the current
   layout. The Dashboard is replaced only when the layout version or a
   category count changes; otherwise its formulas keep it live. Everything
   goes in one batchUpdate, which Google applies completely or not at all. */
async function ensureDashboardAndTabs(spreadsheetId: string, accessToken: string, categoryCounts: number[]) {
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}`;
  const meta = await sheetsFetch(`${base}?fields=sheets.properties`, accessToken);
  const existing: Record<string, any> = {};
  for (const s of meta.sheets || []) existing[s.properties.title] = s.properties;

  const used = new Set(Object.values(existing).map((p: any) => p.sheetId));
  const newId = () => {
    let id = 0;
    do { id = 1 + Math.floor(Math.random() * 2000000000); } while (used.has(id));
    used.add(id);
    return id;
  };

  const signature = [LAYOUT_VERSION, ...categoryCounts].join(':');
  let current = '';
  if (existing['Dashboard']) {
    // Unreadable just means it isn't our current layout, so rebuild it.
    const cell = await sheetsFetch(`${base}/values/Dashboard!Z1`, accessToken).catch(() => ({}));
    current = cell.values?.[0]?.[0] || '';
  }
  const rebuild = current !== signature;

  const requests: any[] = [];
  const tabColors = ['#10B981', '#F43F5E', '#3B82F6'];
  DATA_TABS.forEach((title, i) => {
    const props = existing[title];
    if (props?.gridProperties?.frozenRowCount) return; // already formatted
    const sheetId = props ? props.sheetId : newId();
    if (!props) requests.push({ addSheet: { properties: { sheetId, title } } });
    requests.push(...dataTabRequests(sheetId, tabColors[i]));
  });
  for (const title of ['Entries', 'Pro Dashboard', ...(rebuild ? ['Dashboard'] : [])]) {
    if (existing[title]) requests.push({ deleteSheet: { sheetId: existing[title].sheetId } });
  }
  if (rebuild) requests.push(...dashboardRequests(newId(), categoryCounts, signature));
  if (!requests.length) return;
  await sheetsFetch(`${base}:batchUpdate`, accessToken, { method: 'POST', body: JSON.stringify({ requests }) });

  if (!rebuild) return;
  // Pie slices have no colour setting in the API; they follow the theme.
  // Purely cosmetic, so a failure here must not stop the sync.
  const theme = {
    TEXT: '#000000', BACKGROUND: '#FFFFFF', LINK: '#1155CC', ACCENT1: '#2563EB', ACCENT2: '#10B981',
    ACCENT3: '#F59E0B', ACCENT4: '#8B5CF6', ACCENT5: '#EC4899', ACCENT6: '#06B6D4',
  };
  await sheetsFetch(`${base}:batchUpdate`, accessToken, { method: 'POST', body: JSON.stringify({ requests: [{
    updateSpreadsheetProperties: {
      properties: { spreadsheetTheme: {
        primaryFontFamily: 'Arial',
        themeColors: Object.entries(theme).map(([colorType, hex]) => ({ colorType, color: { rgbColor: hexToRgb(hex) } })),
      } },
      fields: 'spreadsheetTheme',
    },
  }] }) }).catch(err => console.error('theme colours not applied', err));
}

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

  // Claim a short lease before doing anything else. If a sync for this
  // account is already running (its lease hasn't expired yet), stand down
  // rather than racing it — two overlapping syncs interleaving their
  // clear-then-write steps is exactly how duplicated, inflated totals
  // happen. Whichever one is already in flight will cover this round of
  // changes too, since it reads from the same table.
  const nowIso = new Date().toISOString();
  const leaseUntil = new Date(Date.now() + 60000).toISOString();
  const { data: claimed } = await admin
    .from('sheets_links')
    .update({ syncing_until: leaseUntil })
    .eq('user_id', user.id)
    .or(`syncing_until.is.null,syncing_until.lt.${nowIso}`)
    .select('user_id');
  if (!claimed || !claimed.length) {
    return Response.json({ ok: true, connected: true, skipped: true, message: 'A sync was already running; this one was skipped.' }, { headers: cors });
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

    const spreadsheetId = link.spreadsheet_id;

    // 2. This account's current entries, split by type into the three tabs.
    // Supabase/PostgREST caps a single query at 1000 rows by default, so an
    // account with more entries than that needs paging through — otherwise
    // everything past the 1000th-oldest entry silently never gets fetched,
    // which is exactly why the sheet would stall at some fixed date and
    // never catch up no matter how often it's re-synced.
    const entries: any[] = [];
    const PAGE_SIZE = 1000;
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data: page, error: pageErr } = await admin
        .from('entries')
        .select('type, category, amount, pay_method, occurred_at')
        .eq('user_id', user.id)
        .is('deleted_at', null)
        // id as a tiebreaker: occurred_at alone isn't unique (two entries can
        // share the same timestamp), and Postgres doesn't guarantee a stable
        // order for ties across separate paged queries without one — a tie
        // landing right on a page boundary could otherwise get fetched twice
        // (inflating every total) or skipped, depending how it falls.
        .order('occurred_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (pageErr) throw pageErr;
      entries.push(...(page ?? []));
      if (!page || page.length < PAGE_SIZE) break;
    }

    const toRow = (e: any) => [
      new Date(e.occurred_at).toISOString().slice(0, 10),
      e.category,
      Number(e.amount),
      e.pay_method || '',
    ];
    const byTab: Record<string, any[][]> = { Income: [], 'Business Expenses': [], 'Home Expenses': [] };
    for (const e of entries ?? []) {
      const tab = e.type === 'income' ? 'Income' : e.type === 'business' ? 'Business Expenses' : 'Home Expenses';
      byTab[tab].push(toRow(e));
    }

    // 3. Tabs and Dashboard, sized to the categories actually in use.
    const categoryCounts = DATA_TABS.map(tab => new Set(byTab[tab].map(row => row[1]).filter(Boolean)).size);
    await ensureDashboardAndTabs(spreadsheetId, tok.access_token, categoryCounts);

    const base = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values`;
    const headers = { 'Authorization': 'Bearer ' + tok.access_token, 'Content-Type': 'application/json' };

    // 4. Clear old data rows (keep the header), then write the current set —
    // for each of the three tabs.
    for (const tab of ['Income', 'Business Expenses', 'Home Expenses']) {
      const range = `'${tab}'`;
      await fetch(`${base}/${range}!A2:D100000:clear`, { method: 'POST', headers, body: '{}' });
      if (byTab[tab].length) {
        await fetch(`${base}/${range}!A2?valueInputOption=RAW`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ values: byTab[tab] }),
        });
      }
    }

    await admin.from('sheets_links').update({ last_synced_at: new Date().toISOString(), syncing_until: null }).eq('user_id', user.id);

    const total = (entries ?? []).length;
    return Response.json({ ok: true, connected: true, rows: total }, { headers: cors });
  } catch (err) {
    console.error('sheets-sync error', err);
    // Release the lease even on failure — otherwise one failed sync would
    // block every later one (automatic and manual alike) for up to a
    // minute, for no benefit.
    try { await admin.from('sheets_links').update({ syncing_until: null }).eq('user_id', user.id); } catch { /* lease just expires on its own */ }
    return Response.json({ ok: false, message: 'Could not sync to Google Sheets.' }, { status: 500, headers: cors });
  }
});
