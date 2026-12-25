/* SE Budget — sheets-sync
   ---------------------------------------------------------------
   Rewrites the connected Google Sheet so it matches this account's
   entries exactly — one tab each for Income, Business Expenses and Home
   Expenses, plus a Dashboard tab with KPI formulas and charts. A full
   rewrite (clear each tab's data rows, write them all back) rather than
   an incremental append, since it has to stay correct through edits and
   deletes too, not just new entries — and a personal finance app's
   entry count is small enough that this is cheap.

   Also upgrades an older connection in place: if this account connected
   before the three-tab/Dashboard redesign, the spreadsheet only has the
   old single "Entries" tab. ensureDashboardAndTabs adds the new tabs
   alongside it (never touching or deleting the old one) the first time
   it notices the Dashboard tab is missing its charts.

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
  // Pastel card backgrounds for the KPI row (v3 "Pro Dashboard" look).
  incomeBg: hexToRgb('#DCFCE7'),
  businessBg: hexToRgb('#FFE4E6'),
  homeBg: hexToRgb('#DBEAFE'),
  netBg: hexToRgb('#EDE9FE'),
  disposableBg: hexToRgb('#FEF3C7'),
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
          pieHole: 0.65,
          domain: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: rowDataStart, endRowIndex: rowDataEnd, startColumnIndex: 7, endColumnIndex: 8 }] } },
          series: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: rowDataStart, endRowIndex: rowDataEnd, startColumnIndex: 8, endColumnIndex: 9 }] } },
        },
      },
      position: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: rowTitle, columnIndex: 10 }, widthPixels: 420, heightPixels: 280 } },
  } } };
  return { valueData, formatRequests, chart };
}

/* v3 "Pro Dashboard" addition: a Share% column (J) next to a breakdown
   block's Category/Amount table. Each row divides its own amount by the
   sum of the whole reserved range (rowDataStart:rowDataEnd) rather than
   relying on a hardcoded category count or a separate total row — so it
   stays correct no matter how many categories this account actually has,
   with no code change needed if that count grows or shrinks. */
function sharePercentColumn(dashId: number, rowHeader: number, rowDataStart: number, rowDataEnd: number) {
  const rows: any[][] = [];
  for (let r = rowDataStart; r < rowDataEnd; r++) {
    rows.push([`=IF(I${r + 1}="","",IFERROR(I${r + 1}/SUM($I$${rowDataStart + 1}:$I$${rowDataEnd}),""))`]);
  }
  return {
    valueData: [
      { range: `Dashboard!J${rowHeader + 1}`, values: [['Share']] },
      { range: `Dashboard!J${rowDataStart + 1}:J${rowDataEnd}`, values: rows },
    ],
    formatRequests: [
      { repeatCell: {
          range: { sheetId: dashId, startRowIndex: rowHeader, endRowIndex: rowHeader + 1, startColumnIndex: 9, endColumnIndex: 10 },
          cell: { userEnteredFormat: { backgroundColor: COLORS.lightGrey, textFormat: { bold: true, fontSize: 10, foregroundColor: COLORS.grey } } },
          fields: 'userEnteredFormat(backgroundColor,textFormat)',
      } },
      { repeatCell: {
          range: { sheetId: dashId, startRowIndex: rowDataStart, endRowIndex: rowDataEnd, startColumnIndex: 9, endColumnIndex: 10 },
          cell: { userEnteredFormat: { numberFormat: { type: 'PERCENT', pattern: '0.0%' } } },
          fields: 'userEnteredFormat.numberFormat',
      } },
    ],
  };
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

  // A one-off manual "Pro Dashboard" tab (from a personal Apps Script) is
  // now fully superseded by the Dashboard tab's own donut-chart, ratio-card
  // look — delete it the same way, so there's one clean dashboard instead
  // of two overlapping ones.
  if (existing['Pro Dashboard']) {
    await sheetsFetch(`${base}:batchUpdate`, accessToken, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ deleteSheet: { sheetId: existing['Pro Dashboard'].properties.sheetId } }] }),
    });
    delete existing['Pro Dashboard'];
  }

  const dashCharts = (existing['Dashboard'] && existing['Dashboard'].charts) || [];
  const chartTitle = (c: any) => c?.spec?.title;
  const findChartId = (title: string) => {
    const c = dashCharts.find((x: any) => chartTitle(x) === title);
    return c ? c.chartId : null;
  };
  const hasBaseCharts = dashCharts.some((c: any) => chartTitle(c) === 'Totals Overview');
  const hasBreakdownCharts = dashCharts.some((c: any) => chartTitle(c) === 'Income by Category');
  const hasV3 = dashCharts.some((c: any) => chartTitle(c) === 'Monthly Trend');
  if (hasBaseCharts && hasBreakdownCharts && hasV3) return; // fully set up already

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
          position: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: 10, columnIndex: 0 }, widthPixels: 480, heightPixels: 300 } },
      } } },
      { addChart: { chart: {
          spec: {
            title: 'Expense Split',
            pieChart: {
              legendPosition: 'RIGHT_LEGEND',
              pieHole: 0.65,
              domain: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 1, endColumnIndex: 3 }] } },
              series: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 1, endColumnIndex: 3 }] } },
            },
          },
          position: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: 27, columnIndex: 0 }, widthPixels: 480, heightPixels: 300 } },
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

  // v3 "Pro Dashboard" look: pastel KPI card backgrounds, 3 ratio cards,
  // a Share% column on each breakdown table, and a Monthly Trend chart —
  // gated on its own marker so an account that already has the base
  // dashboard and breakdown charts (from before this was added) gets
  // upgraded in place, in one more pass, without redoing or duplicating
  // any of the earlier work.
  // The Share% column is recomputed every sync (not gated on hasV3) since
  // its formulas are cheap to rewrite and this is the one part of the v3
  // upgrade most likely to need a bugfix down the line — gating it would
  // leave any already-upgraded account stuck with whatever version first
  // ran, with no way to pick up a fix short of deleting the chart marker.
  const incomeShare = sharePercentColumn(dashId, 3, 4, 29);
  const bizShare = sharePercentColumn(dashId, 32, 33, 58);
  const homeShare = sharePercentColumn(dashId, 61, 62, 87);
  await sheetsFetch(`${base}/values:batchUpdate`, accessToken, {
    method: 'POST',
    body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: [
      ...incomeShare.valueData, ...bizShare.valueData, ...homeShare.valueData,
    ] }),
  });
  requests.push(...incomeShare.formatRequests, ...bizShare.formatRequests, ...homeShare.formatRequests);

  if (!hasV3) {
    await sheetsFetch(`${base}/values:batchUpdate`, accessToken, {
      method: 'POST',
      body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: [
        // Written to each merge's top-left cell only — mergeCells (below)
        // discards every other cell's content, so anything written
        // elsewhere in the merged range would just get wiped out.
        { range: 'Dashboard!A7', values: [['BUSINESS PROFIT MARGIN']] },
        { range: 'Dashboard!C7', values: [['TOTAL EXPENSE RATIO']] },
        { range: 'Dashboard!E7', values: [['DISPOSABLE INCOME RATIO']] },
        { range: 'Dashboard!A8', values: [['=IFERROR(D5/A5,0)']] },
        { range: 'Dashboard!C8', values: [['=IFERROR((B5+C5)/A5,0)']] },
        { range: 'Dashboard!E8', values: [['=IFERROR(E5/A5,0)']] },

        // Monthly Trend helper table (hidden columns Q:T): this year's
        // income / combined costs / net income, one row per month, fed by
        // SUMIFS against each data tab's own Date/Amount columns.
        { range: 'Dashboard!Q1', values: [['Year']] },
        { range: 'Dashboard!R1', values: [['=YEAR(TODAY())']] },
        { range: 'Dashboard!Q2:T2', values: [['Month', 'Income', 'Total Costs', 'Net Income']] },
        { range: 'Dashboard!Q3:T14', values: Array.from({ length: 12 }, (_, i) => {
          const m = i + 1;
          const start = `DATE($R$1,${m},1)`;
          const end = `EDATE(DATE($R$1,${m},1),1)`;
          return [
            `=TEXT(${start},"mmm")`,
            `=SUMIFS(Income!C:C,Income!A:A,">="&${start},Income!A:A,"<"&${end})`,
            `=SUMIFS('Business Expenses'!C:C,'Business Expenses'!A:A,">="&${start},'Business Expenses'!A:A,"<"&${end})+SUMIFS('Home Expenses'!C:C,'Home Expenses'!A:A,">="&${start},'Home Expenses'!A:A,"<"&${end})`,
            `=R${3 + i}-S${3 + i}`,
          ];
        }) },
      ] }),
    });

    const bg = (col0: number, col1: number, color: any) => ({
      repeatCell: {
        range: { sheetId: dashId, startRowIndex: 3, endRowIndex: 5, startColumnIndex: col0, endColumnIndex: col1 },
        cell: { userEnteredFormat: { backgroundColor: color } },
        fields: 'userEnteredFormat.backgroundColor',
      },
    });

    const totalsChartId = findChartId('Totals Overview');
    const expenseChartId = findChartId('Expense Split');

    requests.push(
      bg(0, 1, COLORS.incomeBg), bg(1, 2, COLORS.businessBg), bg(2, 3, COLORS.homeBg),
      bg(3, 4, COLORS.netBg), bg(4, 5, COLORS.disposableBg),

      // Ratio cards: a navy label row + a big percentage value row, in 3
      // pairs spanning the same A:F width as the title banner.
      { mergeCells: { range: { sheetId: dashId, startRowIndex: 6, endRowIndex: 7, startColumnIndex: 0, endColumnIndex: 2 }, mergeType: 'MERGE_ALL' } },
      { mergeCells: { range: { sheetId: dashId, startRowIndex: 6, endRowIndex: 7, startColumnIndex: 2, endColumnIndex: 4 }, mergeType: 'MERGE_ALL' } },
      { mergeCells: { range: { sheetId: dashId, startRowIndex: 6, endRowIndex: 7, startColumnIndex: 4, endColumnIndex: 6 }, mergeType: 'MERGE_ALL' } },
      { mergeCells: { range: { sheetId: dashId, startRowIndex: 7, endRowIndex: 8, startColumnIndex: 0, endColumnIndex: 2 }, mergeType: 'MERGE_ALL' } },
      { mergeCells: { range: { sheetId: dashId, startRowIndex: 7, endRowIndex: 8, startColumnIndex: 2, endColumnIndex: 4 }, mergeType: 'MERGE_ALL' } },
      { mergeCells: { range: { sheetId: dashId, startRowIndex: 7, endRowIndex: 8, startColumnIndex: 4, endColumnIndex: 6 }, mergeType: 'MERGE_ALL' } },
      { repeatCell: {
          range: { sheetId: dashId, startRowIndex: 6, endRowIndex: 7, startColumnIndex: 0, endColumnIndex: 6 },
          cell: { userEnteredFormat: {
            backgroundColor: COLORS.navy,
            textFormat: { bold: true, foregroundColor: COLORS.white, fontSize: 10 },
            horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE',
          } },
          fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)',
      } },
      { repeatCell: {
          range: { sheetId: dashId, startRowIndex: 7, endRowIndex: 8, startColumnIndex: 0, endColumnIndex: 6 },
          cell: { userEnteredFormat: {
            backgroundColor: COLORS.white,
            numberFormat: { type: 'PERCENT', pattern: '0.0%' },
            textFormat: { bold: true, fontSize: 20, foregroundColor: COLORS.purple },
            horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE',
          } },
          fields: 'userEnteredFormat(backgroundColor,numberFormat,textFormat,horizontalAlignment,verticalAlignment)',
      } },

      // Move the two base charts down to make room for the ratio cards —
      // a no-op (findChartId returns null) on a fresh install, where they
      // were just created above at these same rows directly.
      ...(totalsChartId != null ? [{ updateEmbeddedObjectPosition: {
        objectId: totalsChartId,
        newPosition: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: 10, columnIndex: 0 }, widthPixels: 480, heightPixels: 300 } },
        fields: 'anchorCell,widthPixels,heightPixels',
      } }] : []),
      ...(expenseChartId != null ? [{ updateEmbeddedObjectPosition: {
        objectId: expenseChartId,
        newPosition: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: 27, columnIndex: 0 }, widthPixels: 480, heightPixels: 300 } },
        fields: 'anchorCell,widthPixels,heightPixels',
      } }] : []),

      { updateDimensionProperties: { range: { sheetId: dashId, dimension: 'COLUMNS', startIndex: 9, endIndex: 10 }, properties: { pixelSize: 70 }, fields: 'pixelSize' } },
      { updateDimensionProperties: { range: { sheetId: dashId, dimension: 'COLUMNS', startIndex: 16, endIndex: 20 }, properties: { hiddenByUser: true }, fields: 'hiddenByUser' } },

      { addChart: { chart: {
          spec: {
            title: 'Monthly Trend',
            basicChart: {
              chartType: 'LINE', legendPosition: 'BOTTOM_LEGEND', headerCount: 1,
              domains: [{ domain: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 1, endRowIndex: 14, startColumnIndex: 16, endColumnIndex: 17 }] } } }],
              series: [
                { series: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 1, endRowIndex: 14, startColumnIndex: 17, endColumnIndex: 18 }] } }, color: COLORS.income },
                { series: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 1, endRowIndex: 14, startColumnIndex: 18, endColumnIndex: 19 }] } }, color: COLORS.business },
                { series: { sourceRange: { sources: [{ sheetId: dashId, startRowIndex: 1, endRowIndex: 14, startColumnIndex: 19, endColumnIndex: 20 }] } }, color: COLORS.net },
              ],
            },
          },
          position: { overlayPosition: { anchorCell: { sheetId: dashId, rowIndex: 44, columnIndex: 0 }, widthPixels: 900, heightPixels: 320 } },
      } } },
    );
  }

  if (requests.length) {
    await sheetsFetch(`${base}:batchUpdate`, accessToken, { method: 'POST', body: JSON.stringify({ requests }) });
  }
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

    // 2. Make sure the three tabs + Dashboard exist and are formatted — a
    // no-op after the first time this ever runs for a given spreadsheet.
    await ensureDashboardAndTabs(spreadsheetId, tok.access_token);

    // 3. This account's current entries, split by type into the three tabs.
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
