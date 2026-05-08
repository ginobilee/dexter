/**
 * Result formatters — convert raw financial API JSON into compact
 * markdown tables for efficient model consumption.
 *
 * Each formatter takes the raw `data` field from a sub-tool result
 * and returns a human-readable string that's 5-10x smaller.
 */

// ---------------------------------------------------------------------------
// Number formatting helpers
// ---------------------------------------------------------------------------

function fmtNum(n: unknown): string {
  if (n === null || n === undefined) return '—';
  const num = Number(n);
  if (isNaN(num)) return '—';
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1e12) return `${sign}${(abs / 1e12).toFixed(1)}T`;
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${abs.toFixed(0)}`;
}

function fmtPct(n: unknown): string {
  if (n === null || n === undefined) return '—';
  const num = Number(n);
  if (isNaN(num)) return '—';
  return `${(num * 100).toFixed(1)}%`;
}

function fmtPrice(n: unknown): string {
  if (n === null || n === undefined) return '—';
  const num = Number(n);
  if (isNaN(num)) return '—';
  return `$${num.toFixed(2)}`;
}

function fmtCny(n: unknown): string {
  if (n === null || n === undefined) return '—';
  const num = Number(n);
  if (isNaN(num)) return '—';
  return `¥${num.toFixed(2)}`;
}

function fmtDate(d: unknown): string {
  if (!d) return '—';
  const str = String(d);
  // "2024-12-31" → "Q4 24" for quarterly, "2024" for annual
  if (str.length >= 10) {
    const month = parseInt(str.slice(5, 7), 10);
    const year = str.slice(2, 4);
    const quarter = Math.ceil(month / 3);
    return `Q${quarter} ${year}`;
  }
  return str;
}

type Rec = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Financial statement formatters
// ---------------------------------------------------------------------------

export function formatIncomeStatements(data: unknown, args?: Rec): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No income statement data available.';
  const ticker = (args?.ticker as string)?.toUpperCase() ?? '';
  const lines = [`${ticker} Income Statement`, ''];
  lines.push('| Period | Revenue | Op Inc | Net Inc | EPS |');
  lines.push('|--------|---------|--------|---------|-----|');
  for (const row of items as Rec[]) {
    lines.push(`| ${fmtDate(row.report_period)} | ${fmtNum(row.revenue)} | ${fmtNum(row.operating_income)} | ${fmtNum(row.net_income)} | ${fmtPrice(row.earnings_per_share ?? row.basic_earnings_per_share)} |`);
  }
  return lines.join('\n');
}

export function formatBalanceSheets(data: unknown, args?: Rec): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No balance sheet data available.';
  const ticker = (args?.ticker as string)?.toUpperCase() ?? '';
  const lines = [`${ticker} Balance Sheet`, ''];
  lines.push('| Period | Total Assets | Total Liab | Equity | Cash |');
  lines.push('|--------|-------------|------------|--------|------|');
  for (const row of items as Rec[]) {
    lines.push(`| ${fmtDate(row.report_period)} | ${fmtNum(row.total_assets)} | ${fmtNum(row.total_liabilities)} | ${fmtNum(row.shareholders_equity ?? row.total_equity)} | ${fmtNum(row.cash_and_equivalents)} |`);
  }
  return lines.join('\n');
}

export function formatCashFlowStatements(data: unknown, args?: Rec): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No cash flow data available.';
  const ticker = (args?.ticker as string)?.toUpperCase() ?? '';
  const lines = [`${ticker} Cash Flow`, ''];
  lines.push('| Period | Op CF | CapEx | FCF |');
  lines.push('|--------|-------|-------|-----|');
  for (const row of items as Rec[]) {
    const opCF = Number(row.operating_cash_flow ?? row.net_cash_flow_from_operations ?? 0);
    const capex = Math.abs(Number(row.capital_expenditure ?? row.capital_expenditures ?? 0));
    const fcf = opCF - capex;
    lines.push(`| ${fmtDate(row.report_period)} | ${fmtNum(opCF)} | ${fmtNum(capex)} | ${fmtNum(fcf)} |`);
  }
  return lines.join('\n');
}

export function formatAllFinancials(data: unknown, args?: Rec): string {
  const rec = (data && typeof data === 'object') ? data as Rec : {};
  const parts: string[] = [];
  if (rec.income_statements) parts.push(formatIncomeStatements(rec.income_statements, args));
  if (rec.balance_sheets) parts.push(formatBalanceSheets(rec.balance_sheets, args));
  if (rec.cash_flow_statements) parts.push(formatCashFlowStatements(rec.cash_flow_statements, args));
  return parts.length > 0 ? parts.join('\n\n') : 'No financial data available.';
}

// ---------------------------------------------------------------------------
// Key ratios / metrics
// ---------------------------------------------------------------------------

export function formatKeyRatios(data: unknown, args?: Rec): string {
  const d = (data && typeof data === 'object') ? data as Rec : {};
  if (Object.keys(d).length === 0) return 'No key metrics available.';
  const ticker = ((d.ticker ?? args?.ticker) as string)?.toUpperCase() ?? '';
  const lines = [`${ticker} Key Metrics`];
  lines.push(`- Market Cap: ${fmtNum(d.market_cap)}`);
  lines.push(`- P/E: ${d.pe_ratio ?? '—'} | EPS: ${fmtPrice(d.eps)}`);
  lines.push(`- Revenue Growth: ${fmtPct(d.revenue_growth_rate)} | Earnings Growth: ${fmtPct(d.earnings_growth_rate)}`);
  if (d.gross_margin !== undefined || d.operating_margin !== undefined || d.net_margin !== undefined) {
    lines.push(`- Gross Margin: ${fmtPct(d.gross_margin)} | Op Margin: ${fmtPct(d.operating_margin)} | Net Margin: ${fmtPct(d.net_margin)}`);
  }
  if (d.roe !== undefined) lines.push(`- ROE: ${fmtPct(d.roe)} | ROIC: ${fmtPct(d.roic)}`);
  if (d.dividend_yield !== undefined) lines.push(`- Dividend Yield: ${fmtPct(d.dividend_yield)}`);
  if (d.debt_to_equity !== undefined) lines.push(`- D/E: ${Number(d.debt_to_equity)?.toFixed(2) ?? '—'}`);
  return lines.join('\n');
}

export function formatHistoricalKeyRatios(data: unknown, args?: Rec): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No historical metrics available.';
  const ticker = (args?.ticker as string)?.toUpperCase() ?? '';
  const lines = [`${ticker} Historical Metrics`, ''];
  lines.push('| Period | P/E | EPS | Rev Growth | Op Margin | ROE |');
  lines.push('|--------|-----|-----|------------|-----------|-----|');
  for (const row of items as Rec[]) {
    lines.push(`| ${fmtDate(row.report_period ?? row.date)} | ${row.pe_ratio ?? '—'} | ${fmtPrice(row.eps)} | ${fmtPct(row.revenue_growth_rate)} | ${fmtPct(row.operating_margin)} | ${fmtPct(row.roe)} |`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Market data formatters
// ---------------------------------------------------------------------------

export function formatStockPrice(data: unknown): string {
  const d = (data && typeof data === 'object') ? data as Rec : {};
  const ticker = (d.ticker as string)?.toUpperCase() ?? '';
  return `${ticker}: ${fmtPrice(d.close ?? d.price)} (H: ${fmtPrice(d.high)} L: ${fmtPrice(d.low)}) Vol: ${fmtNum(d.volume)}`;
}

export function formatStockPrices(data: unknown): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No price history available.';
  const lines = ['Price History', ''];
  lines.push('| Date | Open | Close | Volume |');
  lines.push('|------|------|-------|--------|');
  for (const row of items.slice(0, 20) as Rec[]) {
    lines.push(`| ${row.date ?? '—'} | ${fmtPrice(row.open)} | ${fmtPrice(row.close)} | ${fmtNum(row.volume)} |`);
  }
  if (items.length > 20) lines.push(`... and ${items.length - 20} more rows`);
  return lines.join('\n');
}

export function formatChinaStockPrice(data: unknown): string {
  const d = (data && typeof data === 'object') ? data as Rec : {};
  const ticker = (d.ticker as string)?.toUpperCase() ?? '';
  const name = d.name ? `${d.name} ` : '';
  const parts = [
    `${name}${ticker}: ${fmtCny(d.close ?? d.price)} (H: ${fmtCny(d.high)} L: ${fmtCny(d.low)})`,
    `Change: ${d.change_percent ?? '—'}%`,
    `Vol: ${fmtNum(d.volume)}`,
    `Turnover: ${fmtNum(d.turnover)}`,
    `Market Cap: ${fmtNum(d.market_cap)}`,
    `P/E TTM: ${d.pe_ttm ?? '—'}`,
    `P/B: ${d.pb ?? '—'}`,
  ];
  return parts.join(' | ');
}

export function formatChinaStockPrices(data: unknown): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No A-share price history available.';
  const lines = ['A-share Price History', ''];
  lines.push('| Date | Open | Close | Change % | Volume | Turnover |');
  lines.push('|------|------|-------|----------|--------|----------|');
  for (const row of items.slice(0, 20) as Rec[]) {
    lines.push(`| ${row.date ?? '—'} | ${fmtCny(row.open)} | ${fmtCny(row.close)} | ${row.change_percent ?? '—'}% | ${fmtNum(row.volume)} | ${fmtNum(row.turnover)} |`);
  }
  if (items.length > 20) lines.push(`... and ${items.length - 20} more rows`);
  return lines.join('\n');
}

function unwrapChinaWorkerData(data: unknown): unknown {
  const rec = (data && typeof data === 'object') ? data as Rec : null;
  return rec && 'source' in rec && 'data' in rec ? rec.data : data;
}

export function formatChinaCompanyProfile(data: unknown): string {
  const d = (unwrapChinaWorkerData(data) && typeof unwrapChinaWorkerData(data) === 'object')
    ? unwrapChinaWorkerData(data) as Rec
    : {};
  const ticker = (d.ticker as string)?.toUpperCase() ?? '';
  const market = d.market ? ` [${d.market}]` : '';
  const profile = String(d.profile ?? 'No profile available.');
  return `${ticker}${market} Company Profile\n\n${profile.slice(0, 4000)}`;
}

export function formatChinaFinancialStatements(data: unknown): string {
  const items = Array.isArray(unwrapChinaWorkerData(data)) ? unwrapChinaWorkerData(data) as Rec[] : [];
  if (items.length === 0) return 'No A/H financial statement data available.';
  const ticker = (items[0]?.ticker as string)?.toUpperCase() ?? '';
  const lines = [`${ticker} A/H Financial Statements`, ''];
  lines.push('Values are reported-period/YTD statement figures, not TTM.');
  lines.push('');
  lines.push('| Period | Total Revenue | Net Profit | Assets | Liab | Op CF | FCF | ROE | Debt |');
  lines.push('|--------|---------------|------------|--------|------|-------|-----|-----|------|');
  for (const row of items.slice(0, 12)) {
    const income = (row.income_statement && typeof row.income_statement === 'object') ? row.income_statement as Rec : {};
    const balance = (row.balance_sheet && typeof row.balance_sheet === 'object') ? row.balance_sheet as Rec : {};
    const cash = (row.cash_flow_statement && typeof row.cash_flow_statement === 'object') ? row.cash_flow_statement as Rec : {};
    const derived = (row.derived_metrics && typeof row.derived_metrics === 'object') ? row.derived_metrics as Rec : {};
    lines.push(`| ${row.report_period ?? '—'} | ${fmtNum(income.revenue)} | ${fmtNum(income.net_profit)} | ${fmtNum(balance.total_assets)} | ${fmtNum(balance.total_liabilities)} | ${fmtNum(cash.operating_cash_flow)} | ${fmtNum(cash.free_cash_flow)} | ${fmtPct(derived.roe)} | ${fmtPct(derived.debt_ratio)} |`);
  }
  if (items.length > 12) lines.push(`... and ${items.length - 12} more periods`);
  return lines.join('\n');
}

export function formatChinaFinancialMetrics(data: unknown): string {
  const d = (unwrapChinaWorkerData(data) && typeof unwrapChinaWorkerData(data) === 'object')
    ? unwrapChinaWorkerData(data) as Rec
    : {};
  const records = Array.isArray(d.records) ? d.records as Rec[] : [];
  if (records.length === 0) return 'No A/H financial metrics available.';
  const ticker = (records[0]?.ticker as string)?.toUpperCase() ?? '';
  const lines = [`${ticker} A/H Financial Metrics`, ''];
  const summary = (d.summary && typeof d.summary === 'object') ? d.summary as Rec : {};
  if (Object.keys(summary).length > 0) {
    lines.push(`Summary: Revenue CAGR ${fmtPct(summary.revenue_cagr)} | Net Profit CAGR ${fmtPct(summary.net_profit_cagr)} | EPS CAGR ${fmtPct(summary.eps_cagr)}`);
    lines.push('');
  }
  lines.push('| Period | Revenue | Net Profit | EPS | ROE | Debt | CF Quality | FCF |');
  lines.push('|--------|---------|------------|-----|-----|------|------------|-----|');
  for (const row of records.slice(0, 12)) {
    const derived = (row.derived_metrics && typeof row.derived_metrics === 'object') ? row.derived_metrics as Rec : {};
    lines.push(`| ${String(row.report_date ?? '—').slice(0, 10)} | ${fmtNum(row.revenue)} | ${fmtNum(row.net_profit)} | ${row.earnings_per_share ?? '—'} | ${fmtPct(derived.roe)} | ${fmtPct(derived.debt_ratio)} | ${fmtPct(derived.cash_flow_quality)} | ${fmtNum(row.free_cash_flow)} |`);
  }
  if (records.length > 12) lines.push(`... and ${records.length - 12} more periods`);
  return lines.join('\n');
}

export function formatChinaDividends(data: unknown): string {
  const d = (unwrapChinaWorkerData(data) && typeof unwrapChinaWorkerData(data) === 'object')
    ? unwrapChinaWorkerData(data) as Rec
    : {};
  const ticker = (d.ticker as string)?.toUpperCase() ?? '';
  const parsed = (d.parsed && typeof d.parsed === 'object') ? d.parsed as Rec : null;
  const lines = [`${ticker} A/H Dividends`, ''];

  if (parsed && Array.isArray(parsed.columns) && Array.isArray(parsed.data)) {
    const columns = parsed.columns as unknown[];
    const rows = parsed.data as unknown[][];
    lines.push(`Columns: ${columns.map(String).join(', ')}`);
    for (const row of rows.slice(0, 8)) {
      lines.push(`- ${row.map((value) => value ?? '—').join(' | ')}`);
    }
    if (rows.length > 8) lines.push(`... and ${rows.length - 8} more rows`);
    return lines.join('\n');
  }

  const raw = String(d.raw ?? 'No dividend data available.');
  return `${lines.join('\n')}${raw.slice(0, 4000)}`;
}

export function formatChinaValuationHistory(data: unknown): string {
  const d = unwrapChinaWorkerData(data);
  const payload = (d && typeof d === 'object') ? d as Rec : {};
  if (payload.snapshot && typeof payload.snapshot === 'object') {
    const snapshot = payload.snapshot as Rec;
    const lines = ['A/H Valuation Snapshot', ''];
    lines.push('| Date | PE TTM | PB | PS TTM | PCF TTM |');
    lines.push('|------|--------|----|--------|---------|');
    lines.push(`| ${payload.snapshot_date ?? '—'} | ${snapshot['市盈率-TTM'] ?? '—'} | ${snapshot['市净率-MRQ'] ?? '—'} | ${snapshot['市销率-TTM'] ?? '—'} | ${snapshot['市现率-TTM'] ?? '—'} |`);
    return lines.join('\n');
  }
  const series = (payload.data && typeof payload.data === 'object') ? payload.data as Rec : payload;
  const dates = Array.isArray(series.dates) ? series.dates : [];
  if (dates.length === 0) return 'No A/H valuation history available.';
  const lines = ['A/H Valuation History', ''];
  lines.push('| Date | Price | PE | PB | PS/PCF | Market Cap |');
  lines.push('|------|-------|----|----|--------|------------|');
  for (let i = 0; i < Math.min(dates.length, 20); i += 1) {
    const pe = (series.pe_ttm as unknown[] | undefined)?.[i] ?? (series.pe_ratios as unknown[] | undefined)?.[i];
    const psOrPcf = (series.ps_ttm as unknown[] | undefined)?.[i] ?? (series.pcf as unknown[] | undefined)?.[i];
    const marketCap = (series.market_cap as unknown[] | undefined)?.[i] ?? (series.market_caps as unknown[] | undefined)?.[i];
    lines.push(`| ${dates[i] ?? '—'} | ${fmtCny((series.prices as unknown[] | undefined)?.[i])} | ${pe ?? '—'} | ${(series.pb as unknown[] | undefined)?.[i] ?? '—'} | ${psOrPcf ?? '—'} | ${fmtNum(marketCap)} |`);
  }
  if (dates.length > 20) lines.push(`... and ${dates.length - 20} more rows`);
  return lines.join('\n');
}

export function formatNews(data: unknown): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No news articles found.';
  return items.map((item, i) => {
    const d = item as Rec;
    const date = d.date ? String(d.date).slice(0, 10) : '';
    const source = d.source ?? '';
    return `${i + 1}. ${d.title}${source ? ` — ${source}` : ''}${date ? `, ${date}` : ''}`;
  }).join('\n');
}

export function formatInsiderTrades(data: unknown): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No insider trades found.';
  const lines = ['Insider Trades', ''];
  lines.push('| Name | Title | Type | Shares | Price | Date |');
  lines.push('|------|-------|------|--------|-------|------|');
  for (const row of items.slice(0, 15) as Rec[]) {
    lines.push(`| ${row.full_name ?? row.owner ?? '—'} | ${row.officer_title ?? '—'} | ${row.transaction_type ?? '—'} | ${fmtNum(row.shares ?? row.securities_transacted)} | ${fmtPrice(row.price_per_share)} | ${String(row.filing_date ?? row.transaction_date ?? '').slice(0, 10)} |`);
  }
  return lines.join('\n');
}

export function formatAnalystEstimates(data: unknown): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No analyst estimates available.';
  const lines = ['Analyst Estimates', ''];
  lines.push('| Period | Est. Revenue | Est. EPS | # Analysts |');
  lines.push('|--------|-------------|----------|------------|');
  for (const row of items as Rec[]) {
    lines.push(`| ${fmtDate(row.report_period ?? row.date)} | ${fmtNum(row.estimated_revenue_avg ?? row.revenue_estimate)} | ${fmtPrice(row.estimated_eps_avg ?? row.eps_estimate)} | ${row.number_of_analysts ?? '—'} |`);
  }
  return lines.join('\n');
}

export function formatEarnings(data: unknown): string {
  const d = (data && typeof data === 'object') ? data as Rec : {};
  if (Object.keys(d).length === 0) return 'No earnings data available.';
  // Flat shape: each entry IS one filing. data.earnings[0] (already unwrapped upstream)
  // lands on the most recent period's 8-K when present (sorted report_period DESC, filing_date ASC).
  const figures = ((d.quarterly ?? d.annual) && typeof (d.quarterly ?? d.annual) === 'object')
    ? (d.quarterly ?? d.annual) as Rec
    : {};
  const ticker = (d.ticker as string)?.toUpperCase() ?? '';
  const lines: string[] = [];
  const header = `${ticker} Earnings — ${fmtDate(d.report_period)}${d.fiscal_period ? ` (${d.fiscal_period})` : ''}${d.currency ? ` [${d.currency}]` : ''}`;
  lines.push(header.trim());
  lines.push('');
  lines.push(`Source: ${d.source_type ?? '—'} | Filed: ${String(d.filing_date ?? '—').slice(0, 10)} | Accession: ${d.accession_number ?? '—'}`);
  if (figures.revenue !== undefined) lines.push(`Revenue: ${fmtNum(figures.revenue)}`);
  if (figures.net_income !== undefined) lines.push(`Net Income: ${fmtNum(figures.net_income)}`);
  const eps = figures.earnings_per_share ?? figures.eps;
  if (eps !== undefined) lines.push(`EPS: ${fmtPrice(eps)}`);
  if (figures.revenue_surprise !== undefined) lines.push(`Revenue Surprise: ${fmtPct(figures.revenue_surprise)}`);
  if (figures.eps_surprise !== undefined) lines.push(`EPS Surprise: ${fmtPct(figures.eps_surprise)}`);
  return lines.join('\n');
}

export function formatCryptoPrice(data: unknown): string {
  const d = (data && typeof data === 'object') ? data as Rec : {};
  const ticker = (d.ticker as string)?.toUpperCase() ?? '';
  return `${ticker}: ${fmtPrice(d.close ?? d.price)} (H: ${fmtPrice(d.high)} L: ${fmtPrice(d.low)}) Vol: ${fmtNum(d.volume)}`;
}

export function formatFinancialSegments(data: unknown, args?: Rec): string {
  const items = Array.isArray(data) ? data : [];
  if (items.length === 0) return 'No segment data available.';
  const ticker = (args?.ticker as string)?.toUpperCase() ?? '';
  const lines = [`${ticker} Financial Segments`, ''];

  const STATEMENTS = ['income_statement', 'balance_sheet', 'cash_flow_statement'] as const;

  for (const period of items as Rec[]) {
    const header = period.fiscal_period
      ? `${fmtDate(period.report_period)} (${period.fiscal_period})`
      : fmtDate(period.report_period);
    lines.push(`**${header}**`);

    let wroteAny = false;
    for (const statementKey of STATEMENTS) {
      const statement = period[statementKey] as Rec | null | undefined;
      if (!statement || typeof statement !== 'object') continue;

      for (const [metricName, metricValue] of Object.entries(statement)) {
        if (!metricValue || typeof metricValue !== 'object') continue;
        const breakdowns = metricValue as Rec;

        for (const [axisName, axisValue] of Object.entries(breakdowns)) {
          if (!Array.isArray(axisValue) || axisValue.length === 0) continue;
          const metricLabel = formatLabel(metricName);
          const axisLabel = formatLabel(axisName);
          lines.push(`${metricLabel} · ${axisLabel}:`);
          for (const entry of axisValue as Rec[]) {
            const label = entry.label ?? entry.name ?? 'Unknown';
            lines.push(`- ${label}: ${fmtNum(entry.value ?? entry.revenue)}`);
          }
          wroteAny = true;
        }
      }
    }
    if (!wroteAny) {
      lines.push('No segment breakdowns reported.');
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

function formatLabel(s: string): string {
  return s.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// ---------------------------------------------------------------------------
// Formatter registry — maps sub-tool names to formatters
// ---------------------------------------------------------------------------

export const FINANCIAL_FORMATTERS: Record<string, (data: unknown, args?: Rec) => string> = {
  get_income_statements: formatIncomeStatements,
  get_balance_sheets: formatBalanceSheets,
  get_cash_flow_statements: formatCashFlowStatements,
  get_all_financial_statements: formatAllFinancials,
  get_key_ratios: formatKeyRatios,
  get_historical_key_ratios: formatHistoricalKeyRatios,
  get_china_stock_price: formatChinaStockPrice,
  get_china_company_profile: formatChinaCompanyProfile,
  get_china_financial_statements: formatChinaFinancialStatements,
  get_china_financial_metrics: formatChinaFinancialMetrics,
  get_china_dividends: formatChinaDividends,
  get_china_valuation_history: formatChinaValuationHistory,
  get_analyst_estimates: formatAnalystEstimates,
  get_earnings: formatEarnings,
  get_financial_segments: formatFinancialSegments,
};

export const MARKET_DATA_FORMATTERS: Record<string, (data: unknown, args?: Rec) => string> = {
  get_stock_price: formatStockPrice,
  get_stock_price_snapshot: formatStockPrice,
  get_stock_prices: formatStockPrices,
  get_china_stock_price: formatChinaStockPrice,
  get_china_stock_prices: formatChinaStockPrices,
  get_china_valuation_history: formatChinaValuationHistory,
  get_crypto_price_snapshot: formatCryptoPrice,
  get_crypto_prices: formatStockPrices,
  get_company_news: formatNews,
  get_insider_trades: formatInsiderTrades,
};
