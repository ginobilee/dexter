import { createCipheriv, createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

export type GreaterChinaMarket = 'SH' | 'SZ' | 'BJ' | 'HK';

export interface GreaterChinaTicker {
  ticker: string;
  code: string;
  market: GreaterChinaMarket;
  currency: 'CNY' | 'HKD';
}

export type ChinaFinanceAction =
  | 'company_profile'
  | 'financial_statements'
  | 'financial_metrics'
  | 'dividends'
  | 'valuation_history';

export interface ChinaFinanceWorkerOk<T = unknown> {
  ok: true;
  data: T;
  source: string;
  warnings?: string[];
}

export interface ChinaFinanceWorkerError {
  ok: false;
  error: string;
  detail?: string;
}

export type ChinaFinanceWorkerResult<T = unknown> =
  | ChinaFinanceWorkerOk<T>
  | ChinaFinanceWorkerError;

export interface ChinaFinanceWorkerArgs {
  ticker: string;
  market?: string;
  limit?: number;
  period?: string;
  reference_date?: string;
}

type Row = Record<string, unknown>;

const HK_RE = /^(?:HK)?\d{4,5}$|^\d{4,5}\.HK$/i;
const A_SHARE_RE = /^(?:SH|SZ|BJ)?\d{6}$|^\d{6}\.(?:SH|SZ|SS|BJ)$/i;
const DEFAULT_TIMEOUT_MS = 30_000;

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
};

function startsWithAny(value: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => value.startsWith(prefix));
}

export function normalizeGreaterChinaTicker(input: string): GreaterChinaTicker {
  const raw = input.trim().toUpperCase();

  if (raw.endsWith('.HK')) {
    const code = raw.slice(0, -3).padStart(5, '0');
    return { ticker: `HK${code}`, code, market: 'HK', currency: 'HKD' };
  }
  if (raw.startsWith('HK') && /^\d{4,5}$/.test(raw.slice(2))) {
    const code = raw.slice(2).padStart(5, '0');
    return { ticker: `HK${code}`, code, market: 'HK', currency: 'HKD' };
  }
  if (HK_RE.test(raw) && /^\d{4,5}$/.test(raw) && raw.padStart(5, '0').startsWith('0')) {
    const code = raw.padStart(5, '0');
    return { ticker: `HK${code}`, code, market: 'HK', currency: 'HKD' };
  }

  if (!A_SHARE_RE.test(raw)) {
    throw new Error(
      `Invalid A/H ticker '${input}'. Use A-share formats like 600519.SH or HK formats like HK00700 / 00700 / 0700.HK.`,
    );
  }

  const code = raw.replace(/^(SH|SZ|BJ)/, '').replace(/\.(SH|SZ|SS|BJ)$/, '');
  const explicitMarket = raw.startsWith('SH') || raw.endsWith('.SH') || raw.endsWith('.SS')
    ? 'SH'
    : raw.startsWith('SZ') || raw.endsWith('.SZ')
      ? 'SZ'
      : raw.startsWith('BJ') || raw.endsWith('.BJ')
        ? 'BJ'
        : undefined;
  const inferredMarket: GreaterChinaMarket = startsWithAny(code, ['600', '601', '603', '605', '688', '900'])
    ? 'SH'
    : startsWithAny(code, ['000', '001', '002', '003', '300', '301']) || code.startsWith('3')
      ? 'SZ'
      : startsWithAny(code, ['8', '9'])
        ? 'BJ'
        : 'SH';
  const market = explicitMarket ?? inferredMarket;
  return { ticker: `${market}${code}`, code, market, currency: 'CNY' };
}

function cleanValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (Array.isArray(value)) return value.map(cleanValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanValue(item)]));
  }
  return value;
}

function ok<T>(data: T, source: string, warnings?: string[]): ChinaFinanceWorkerOk<T> {
  const payload: ChinaFinanceWorkerOk<T> = { ok: true, data: cleanValue(data) as T, source };
  if (warnings?.length) payload.warnings = warnings;
  return payload;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  let stripped = value.trim();
  if (!stripped || ['false', 'nan', 'none', 'null', '--', '—'].includes(stripped.toLowerCase())) return null;
  let multiplier = 1;
  if (stripped.endsWith('万亿')) {
    multiplier = 1_000_000_000_000;
    stripped = stripped.slice(0, -2);
  } else if (stripped.endsWith('亿')) {
    multiplier = 100_000_000;
    stripped = stripped.slice(0, -1);
  } else if (stripped.endsWith('万')) {
    multiplier = 10_000;
    stripped = stripped.slice(0, -1);
  }
  const num = Number(stripped.replace(/,/g, '').replace(/%/g, '')) * multiplier;
  return Number.isFinite(num) ? num : null;
}

function ratio(numerator: unknown, denominator: unknown): number | null {
  const num = toNumber(numerator);
  const den = toNumber(denominator);
  if (num === null || den === null || den === 0) return null;
  return num / den;
}

function firstNumber(row: Row, keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (toNumber(value) !== null) return value;
  }
  return null;
}

function firstValue(row: Row, keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (value !== null && value !== undefined && value !== '') return value;
  }
  return null;
}

function dateKey(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function dateTuple(value: string): [number, number, number] {
  const [year, month, day] = value.split('-').map(Number);
  return [year ?? 0, month ?? 0, day ?? 0];
}

function periodSortValue(row: Row): number {
  const period = dateKey(row.REPORT_DATE ?? row['报告期'] ?? row.report_period);
  if (!period) return 0;
  const [year, month, day] = dateTuple(period);
  return year * 10_000 + month * 100 + day;
}

function fixturePath(label: string): string | null {
  const fixtureDir = process.env.CHINA_FINANCE_FIXTURE_DIR;
  if (!fixtureDir) return null;
  const safe = label.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '');
  return join(fixtureDir, `${safe}.json`);
}

function readFixture(label: string): unknown | undefined {
  const path = fixturePath(label);
  if (!path || !existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function encodeParams(params: Row = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) search.set(key, String(value));
  }
  return search.toString();
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function httpJson(
  label: string,
  url: string,
  params?: Row,
  options?: { method?: string; headers?: Record<string, string>; timeoutMs?: number },
): Promise<unknown> {
  const fixture = readFixture(label);
  if (fixture !== undefined) return fixture;

  const query = encodeParams(params);
  const requestUrl = query ? `${url}?${query}` : url;
  const response = await fetchWithTimeout(requestUrl, {
    method: options?.method ?? 'GET',
    headers: { ...DEFAULT_HEADERS, ...options?.headers },
  }, options?.timeoutMs ?? 15_000);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return await response.json() as unknown;
}

async function httpText(
  label: string,
  url: string,
  params?: Row,
  options?: { headers?: Record<string, string>; timeoutMs?: number },
): Promise<string> {
  const fixture = readFixture(label);
  if (fixture !== undefined) return typeof fixture === 'string' ? fixture : JSON.stringify(fixture);

  const query = encodeParams(params);
  const requestUrl = query ? `${url}?${query}` : url;
  const response = await fetchWithTimeout(requestUrl, {
    headers: { ...DEFAULT_HEADERS, ...options?.headers },
  }, options?.timeoutMs ?? 15_000);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return await response.text();
}

async function sourceFetch<T>(label: string, fn: () => Promise<T>, warnings: string[]): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    warnings.push(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function resultRows(payload: unknown): Row[] {
  if (!payload || typeof payload !== 'object') return [];
  const record = payload as Row;
  const result = record.result;
  if (result && typeof result === 'object' && Array.isArray((result as Row).data)) {
    return ((result as Row).data as unknown[]).filter(isRow);
  }
  if (Array.isArray(record.data)) return record.data.filter(isRow);
  if (Array.isArray(record.records)) return record.records.filter(isRow);
  return [];
}

function isRow(value: unknown): value is Row {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

async function emRows(label: string, reportName: string, params: Row): Promise<Row[]> {
  const payload = await httpJson(label, 'https://datacenter.eastmoney.com/securities/api/data/v1/get', {
    reportName,
    ...params,
  });
  return resultRows(payload);
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

async function aShareCompanyType(symbol: string, warnings: string[]): Promise<string> {
  const text = await sourceFetch(
    'eastmoney/company_type',
    () => httpText(
      `eastmoney_a_company_type_${symbol}`,
      'https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/Index',
      { type: 'web', code: symbol.toLowerCase() },
    ),
    warnings,
  );
  if (typeof text === 'string') {
    const match = text.match(/id=["']hidctype["'][^>]*value=["']([^"']+)["']/);
    if (match?.[1]) return match[1];
  }
  warnings.push('eastmoney/company_type unavailable; trying common companyType values');
  return '4';
}

async function aShareReportDates(symbol: string, companyType: string, prefix: string, warnings: string[]): Promise<string[]> {
  const payload = await sourceFetch(
    `eastmoney/${prefix}DateAjaxNew`,
    () => httpJson(
      `eastmoney_a_${prefix}_dates_${symbol}`,
      `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/${prefix}DateAjaxNew`,
      { companyType, reportDateType: '0', code: symbol },
    ),
    warnings,
  );
  return resultRows(payload).map((row) => dateKey(row.REPORT_DATE)).filter((day): day is string => Boolean(day));
}

async function aShareReportRows(symbol: string, prefix: string, companyType: string, warnings: string[]): Promise<Row[]> {
  const dates = await aShareReportDates(symbol, companyType, prefix, warnings);
  const rows: Row[] = [];
  for (const chunk of chunks(dates, 5)) {
    const payload = await sourceFetch(
      `eastmoney/${prefix}AjaxNew`,
      () => httpJson(
        `eastmoney_a_${prefix}_rows_${symbol}_${chunk.join('_')}`,
        `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/${prefix}AjaxNew`,
        {
          companyType,
          reportDateType: '0',
          reportType: '1',
          code: symbol,
          dates: chunk.join(','),
        },
      ),
      warnings,
    );
    rows.push(...resultRows(payload));
  }
  return rows.sort((a, b) => periodSortValue(b) - periodSortValue(a));
}

async function fetchAShareStatementRows(normalized: GreaterChinaTicker, limit: number, warnings: string[]): Promise<Row[]> {
  const symbol = normalized.ticker;
  const companyType = await aShareCompanyType(symbol, warnings);
  const fetchAll = async (ctype: string) => Promise.all([
    aShareReportRows(symbol, 'lrb', ctype, warnings),
    aShareReportRows(symbol, 'zcfzb', ctype, warnings),
    aShareReportRows(symbol, 'xjllb', ctype, warnings),
  ]);

  let [profit, balance, cash] = await fetchAll(companyType);
  if (!profit.length && !balance.length && !cash.length && companyType !== '3') {
    warnings.push('eastmoney/companyType fallback to 3');
    [profit, balance, cash] = await fetchAll('3');
  }
  return addTtmFields(mergeRowsByPeriod(profit, balance, cash)).slice(0, Math.max(limit, 20));
}

async function hkReportPeriods(code: string, warnings: string[]): Promise<string[]> {
  const rows = await sourceFetch(
    'eastmoney/hk_report_summary',
    () => emRows(
      `eastmoney_hk_report_summary_${code}`,
      'RPT_CUSTOM_HKSK_APPFN_CASHFLOW_SUMMARY',
      {
        columns: 'SECUCODE,SECURITY_CODE,SECURITY_NAME_ABBR,START_DATE,REPORT_DATE,FISCAL_YEAR,CURRENCY,ACCOUNT_STANDARD,REPORT_TYPE',
        quoteColumns: '',
        filter: `(SECUCODE="${code}.HK")`,
        source: 'F10',
        client: 'PC',
      },
    ),
    warnings,
  );
  if (!rows?.length) return [];
  const reportList = rows[0]?.REPORT_LIST;
  if (Array.isArray(reportList)) {
    return reportList.filter(isRow).map((row) => dateKey(row.REPORT_DATE)).filter((day): day is string => Boolean(day));
  }
  return rows.map((row) => dateKey(row.REPORT_DATE)).filter((day): day is string => Boolean(day));
}

async function hkReportRows(code: string, reportName: string, dates: string[], warnings: string[]): Promise<Row[]> {
  if (!dates.length) return [];
  const quotedDates = dates.join("','");
  const columns = reportName === 'RPT_HKF10_FN_BALANCE_PC'
    ? 'SECUCODE,SECURITY_CODE,SECURITY_NAME_ABBR,ORG_CODE,REPORT_DATE,DATE_TYPE_CODE,FISCAL_YEAR,STD_ITEM_CODE,STD_ITEM_NAME,AMOUNT,STD_REPORT_DATE'
    : 'SECUCODE,SECURITY_CODE,SECURITY_NAME_ABBR,ORG_CODE,REPORT_DATE,DATE_TYPE_CODE,FISCAL_YEAR,START_DATE,STD_ITEM_CODE,STD_ITEM_NAME,AMOUNT';
  const rows = await sourceFetch(
    `eastmoney/${reportName}`,
    () => emRows(
      `eastmoney_hk_${reportName}_${code}_${createHash('md5').update(dates.join(',')).digest('hex').slice(0, 8)}`,
      reportName,
      {
        columns,
        quoteColumns: '',
        filter: `(SECUCODE="${code}.HK")(REPORT_DATE in ('${quotedDates}'))`,
        pageNumber: '1',
        pageSize: '',
        sortTypes: '-1,1',
        sortColumns: 'REPORT_DATE,STD_ITEM_CODE',
        source: 'F10',
        client: 'PC',
      },
    ),
    warnings,
  );
  return rows ?? [];
}

async function fetchHkStatementRows(normalized: GreaterChinaTicker, limit: number, warnings: string[]): Promise<Row[]> {
  const dates = (await hkReportPeriods(normalized.code, warnings)).slice(0, Math.max(limit + 4, 20));
  const [profit, balance, cash] = await Promise.all([
    hkReportRows(normalized.code, 'RPT_HKF10_FN_INCOME_PC', dates, warnings).then(pivotHkLongRows),
    hkReportRows(normalized.code, 'RPT_HKF10_FN_BALANCE_PC', dates, warnings).then(pivotHkLongRows),
    hkReportRows(normalized.code, 'RPT_HKF10_FN_CASHFLOW_PC', dates, warnings).then(pivotHkLongRows),
  ]);
  return addTtmFields(mergeRowsByPeriod(profit, balance, cash)).slice(0, Math.max(limit, 20));
}

async function aShareProfile(normalized: GreaterChinaTicker, warnings: string[]): Promise<Row[]> {
  const marketCode = normalized.market === 'SH' ? 1 : 0;
  const fields = 'f43,f57,f58,f84,f85,f116,f117,f127,f189,f46,f44,f45,f60,f162,f167,f168,f169,f170';
  const payload = await sourceFetch(
    'eastmoney/stock_profile',
    () => httpJson(
      `eastmoney_a_profile_${normalized.code}`,
      'https://push2.eastmoney.com/api/qt/stock/get',
      { fltt: '2', invt: '2', fields, secid: `${marketCode}.${normalized.code}` },
    ),
    warnings,
  );
  const data = isRow(payload) && isRow(payload.data) ? payload.data : null;
  if (!data) return [];
  const mapping: Record<string, string> = {
    f57: '股票代码',
    f58: '股票简称',
    f84: '总股本',
    f85: '流通股',
    f127: '行业',
    f116: '总市值',
    f117: '流通市值',
    f189: '上市时间',
    f43: '最新',
  };
  return Object.entries(mapping)
    .filter(([field]) => data[field] !== null && data[field] !== undefined)
    .map(([field, label]) => ({ item: label, value: data[field] }));
}

async function hkCompanyProfile(normalized: GreaterChinaTicker, warnings: string[]): Promise<Row> {
  const company = await sourceFetch(
    'eastmoney/hk_company_profile',
    () => emRows(
      `eastmoney_hk_company_profile_${normalized.code}`,
      'RPT_HKF10_INFO_ORGPROFILE',
      {
        columns: 'SECUCODE,SECURITY_CODE,ORG_NAME,ORG_EN_ABBR,BELONG_INDUSTRY,FOUND_DATE,CHAIRMAN,SECRETARY,ACCOUNT_FIRM,REG_ADDRESS,ADDRESS,YEAR_SETTLE_DAY,EMP_NUM,ORG_TEL,ORG_FAX,ORG_EMAIL,ORG_WEB,ORG_PROFILE,REG_PLACE',
        quoteColumns: '',
        filter: `(SECUCODE="${normalized.code}.HK")`,
        pageNumber: '1',
        pageSize: '200',
        source: 'F10',
        client: 'PC',
      },
    ),
    warnings,
  );
  const security = await sourceFetch(
    'eastmoney/hk_security_profile',
    () => emRows(
      `eastmoney_hk_security_profile_${normalized.code}`,
      'RPT_HKF10_INFO_SECURITYINFO',
      {
        columns: 'SECUCODE,SECURITY_CODE,SECURITY_NAME_ABBR,SECURITY_TYPE,LISTING_DATE,ISIN_CODE,BOARD,TRADE_UNIT,TRADE_MARKET,GANGGUTONGBIAODISHEN,GANGGUTONGBIAODIHU,PAR_VALUE,ISSUE_PRICE,ISSUE_NUM,YEAR_SETTLE_DAY',
        quoteColumns: '',
        filter: `(SECUCODE="${normalized.code}.HK")`,
        pageNumber: '1',
        pageSize: '200',
        source: 'F10',
        client: 'PC',
      },
    ),
    warnings,
  );
  return { company_profile: company ?? [], security_profile: security ?? [] };
}

async function aShareAbstract(code: string, warnings: string[]): Promise<Row[]> {
  const text = await sourceFetch(
    '10jqka/financial_abstract',
    () => httpText(
      `ths_financial_abstract_${code}`,
      `https://basic.10jqka.com.cn/new/${code}/finance.html`,
      undefined,
      { headers: { Referer: `https://basic.10jqka.com.cn/new/${code}/` } },
    ),
    warnings,
  );
  if (typeof text !== 'string') return [];
  const match = text.match(/<p[^>]+id=["']main["'][^>]*>(.*?)<\/p>/s);
  if (!match?.[1]) return [];
  try {
    const data = JSON.parse(decodeHtmlEntities(match[1].trim())) as Row;
    const title = Array.isArray(data.title) ? data.title.map((item) => Array.isArray(item) ? item[0] : item) : [];
    const report = Array.isArray(data.report) ? data.report : [];
    if (!report.length || !Array.isArray(report[0])) return [];
    const rows: Row[] = [];
    for (const [index, period] of (report[0] as unknown[]).entries()) {
      const row: Row = { 报告期: period };
      for (let metricIndex = 1; metricIndex < title.length; metricIndex += 1) {
        const values = Array.isArray(report[metricIndex]) ? report[metricIndex] as unknown[] : [];
        if (index < values.length) row[String(title[metricIndex])] = values[index];
      }
      rows.push(row);
    }
    return rows.sort((a, b) => periodSortValue(b) - periodSortValue(a));
  } catch (error) {
    warnings.push(`10jqka/financial_abstract parse failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

async function hkFinancialIndicators(code: string, warnings: string[]): Promise<Row[]> {
  const rows = await sourceFetch(
    'eastmoney/hk_financial_indicator',
    () => emRows(
      `eastmoney_hk_financial_indicator_${code}`,
      'RPT_CUSTOM_HKF10_FN_MAININDICATORMAX',
      {
        columns: 'ORG_CODE,SECUCODE,SECURITY_CODE,SECURITY_NAME_ABBR,SECURITY_INNER_CODE,REPORT_DATE,BASIC_EPS,PER_NETCASH_OPERATE,BPS,BPS_NEDILUTED,COMMON_ACS,PER_SHARES,ISSUED_COMMON_SHARES,HK_COMMON_SHARES,TOTAL_MARKET_CAP,HKSK_MARKET_CAP,OPERATE_INCOME,OPERATE_INCOME_SQ,OPERATE_INCOME_QOQ,OPERATE_INCOME_QOQ_SQ,HOLDER_PROFIT,HOLDER_PROFIT_SQ,HOLDER_PROFIT_QOQ,HOLDER_PROFIT_QOQ_SQ,PE_TTM,PE_TTM_SQ,PB_TTM,PB_TTM_SQ,NET_PROFIT_RATIO,NET_PROFIT_RATIO_SQ,ROE_AVG,ROE_AVG_SQ,ROA,ROA_SQ,DIVIDEND_TTM,DIVIDEND_LFY,DIVI_RATIO,DIVIDEND_RATE,IS_CNY_CODE',
        quoteColumns: '',
        filter: `(SECUCODE="${code}.HK")`,
        pageNumber: '1',
        pageSize: '200',
        sortTypes: '-1',
        sortColumns: 'REPORT_DATE',
        source: 'F10',
        client: 'PC',
      },
    ),
    warnings,
  );
  return rows ?? [];
}

function cninfoEnckey(timestamp = Math.floor(Date.now() / 1000).toString()): string {
  const key = Buffer.from('1234567887654321', 'utf8');
  const cipher = createCipheriv('aes-128-cbc', key, key);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(timestamp, 'utf8'), cipher.final()]).toString('base64');
}

async function aShareDividends(code: string, warnings: string[]): Promise<Row[]> {
  const payload = await sourceFetch(
    'cninfo/dividend',
    () => httpJson(
      `cninfo_dividend_${code}`,
      'https://webapi.cninfo.com.cn/api/sysapi/p_sysapi1139',
      { scode: code },
      {
        method: 'POST',
        headers: {
          'Accept-Enckey': cninfoEnckey(),
          Origin: 'http://webapi.cninfo.com.cn',
          Referer: 'http://webapi.cninfo.com.cn/',
          'X-Requested-With': 'XMLHttpRequest',
        },
      },
    ),
    warnings,
  );
  const rows = resultRows(payload);
  if (!rows.length) warnings.push('cninfo/dividend returned no rows; CNInfo may have rejected Accept-Enckey');
  const rename: Record<string, string> = {
    F006D: '实施方案公告日期',
    F044V: '分红类型',
    F011N: '转增比例',
    F010N: '送股比例',
    F012N: '派息比例',
    F018D: '股权登记日',
    F020D: '除权日',
    F023D: '派息日',
    F025D: '股份到账日',
    F007V: '实施方案分红说明',
    F001V: '报告时间',
  };
  return rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [rename[key] ?? key, value])));
}

async function hkDividends(code: string, warnings: string[]): Promise<Row[]> {
  const rows = await sourceFetch(
    'eastmoney/hk_dividend',
    () => emRows(
      `eastmoney_hk_dividend_${code}`,
      'RPT_HKF10_MAIN_DIVBASIC',
      {
        columns: 'SECURITY_CODE,UPDATE_DATE,REPORT_TYPE,EX_DIVIDEND_DATE,DIVIDEND_DATE,TRANSFER_END_DATE,YEAR,PLAN_EXPLAIN,IS_BFP',
        quoteColumns: '',
        filter: `(SECURITY_CODE="${code}")(IS_BFP="0")`,
        pageNumber: '1',
        pageSize: '200',
        sortTypes: '-1,-1',
        sortColumns: 'NOTICE_DATE,EX_DIVIDEND_DATE',
        source: 'F10',
        client: 'PC',
      },
    ),
    warnings,
  );
  return rows ?? [];
}

async function baiduValuation(code: string, indicator: string, period: string, warnings: string[]): Promise<Row[]> {
  const payload = await sourceFetch(
    `baidu/valuation/${indicator}`,
    () => httpJson(
      `baidu_valuation_${code}_${indicator}_${period}`,
      'https://gushitong.baidu.com/opendata',
      {
        openapi: '1',
        dspName: 'iphone',
        tn: 'tangram',
        client: 'app',
        query: indicator,
        code,
        word: '',
        resource_id: '51171',
        market: 'ab',
        tag: indicator,
        chart_select: period,
        industry_select: '',
        skip_industry: '1',
        finClientType: 'pc',
      },
    ),
    warnings,
  );
  try {
    const body = (((payload as Row).Result as Row[])[0].DisplayData as Row).resultData as Row;
    const chartBody = (((((body.tplData as Row).result as Row).chartInfo as Row[])[0]).body) as unknown[];
    return chartBody.flatMap((item) => {
      if (isRow(item)) return [{ date: item.date ?? item.x, value: item.value ?? item.y }];
      if (Array.isArray(item) && item.length >= 2) return [{ date: item[0], value: item[1] }];
      return [];
    });
  } catch {
    return [];
  }
}

async function hkValuationSnapshot(code: string, warnings: string[]): Promise<Row[]> {
  const rows = await sourceFetch(
    'eastmoney/hk_valuation_snapshot',
    () => emRows(
      `eastmoney_hk_valuation_${code}`,
      'RPT_PCF10_INDUSTRY_HKCVALUE',
      {
        columns: 'SECUCODE,SECURITY_CODE,ORG_CODE,REPORT_DATE,TYPE_ID,TYPE_TYPE,TYPE_NAME,TYPE_NAME_EN,CORRE_SECURITY_CODE,CORRE_SECUCODE,CORRE_SECURITY_NAME,PE_TTM,PE_LYR,PB_MQR,PB_LYR,PS_TTM,PS_LYR,PCE_TTM,PCE_LYR,PE_TTM_RANK,PE_LYR_RANK,PB_MQR_RANK,PB_LYR_RANK,PS_TTM_RANK,PS_LYR_RANK,PCE_TTM_RANK,PCE_LYR_RANK',
        quoteColumns: '',
        filter: `(SECUCODE="${code}.HK")(CORRE_SECUCODE="${code}.HK")`,
        pageNumber: '1',
        pageSize: '',
        source: 'F10',
        client: 'PC',
      },
    ),
    warnings,
  );
  const rename: Record<string, string> = {
    CORRE_SECURITY_CODE: '代码',
    CORRE_SECURITY_NAME: '简称',
    PE_TTM: '市盈率-TTM',
    PE_LYR: '市盈率-LYR',
    PB_MQR: '市净率-MRQ',
    PB_LYR: '市净率-LYR',
    PS_TTM: '市销率-TTM',
    PS_LYR: '市销率-LYR',
    PCE_TTM: '市现率-TTM',
    PCE_LYR: '市现率-LYR',
  };
  return (rows ?? []).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [rename[key] ?? key, value])));
}

function cagr(latest: unknown, oldest: unknown, periods: number): number | null {
  const latestNum = toNumber(latest);
  const oldestNum = toNumber(oldest);
  if (latestNum === null || oldestNum === null || oldestNum <= 0 || periods <= 0) return null;
  const result = (latestNum / oldestNum) ** (1 / periods) - 1;
  return Number.isFinite(result) ? result : null;
}

function metricsSummary(records: Row[]): Row {
  if (records.length < 2) return {};
  const latest = records[0]!;
  const oldest = records[records.length - 1]!;
  const periods = records.length - 1;
  return {
    revenue_cagr: cagr(latest.revenue, oldest.revenue, periods),
    net_profit_cagr: cagr(latest.net_profit, oldest.net_profit, periods),
    eps_cagr: cagr(latest.earnings_per_share, oldest.earnings_per_share, periods),
  };
}

function metricToRecord(statement: Row): Row {
  const income = isRow(statement.income_statement) ? statement.income_statement : {};
  const balance = isRow(statement.balance_sheet) ? statement.balance_sheet : {};
  const cash = isRow(statement.cash_flow_statement) ? statement.cash_flow_statement : {};
  const ttm = isRow(statement.ttm_metrics) ? statement.ttm_metrics : {};
  const revenue = toNumber(ttm.revenue) ?? toNumber(income.revenue);
  const netProfit = toNumber(ttm.net_profit) ?? toNumber(income.net_profit);
  const operatingCashFlow = toNumber(ttm.operating_cash_flow) ?? toNumber(cash.operating_cash_flow);
  const freeCashFlow = toNumber(ttm.free_cash_flow) ?? toNumber(cash.free_cash_flow);
  const totalAssets = toNumber(balance.total_assets);
  const totalEquity = toNumber(balance.equity);
  const totalLiabilities = toNumber(balance.total_liabilities);
  return {
    ticker: statement.ticker,
    market: statement.market,
    currency: statement.currency,
    revenue,
    net_profit: netProfit,
    earnings_per_share: toNumber(ttm.eps) ?? toNumber(income.eps),
    total_assets: totalAssets,
    total_equity: totalEquity,
    operating_cash_flow: operatingCashFlow,
    free_cash_flow: freeCashFlow,
    total_liabilities: totalLiabilities,
    report_date: statement.report_period,
    netcash_finance: toNumber(ttm.financing_cash_flow) ?? toNumber(cash.financing_cash_flow),
    netcash_invest: toNumber(ttm.investing_cash_flow) ?? toNumber(cash.investing_cash_flow),
    share_capital: balance.share_capital,
    derived_metrics: {
      roe: ratio(netProfit, totalEquity),
      debt_ratio: ratio(totalLiabilities, totalAssets),
      cash_flow_quality: ratio(operatingCashFlow, netProfit),
    },
  };
}

function isFlowKey(key: string): boolean {
  return new Set([
    'TOTAL_OPERATE_INCOME',
    'OPERATE_INCOME',
    'PARENT_NETPROFIT',
    'NETPROFIT',
    'DEDUCT_PARENT_NETPROFIT',
    'BASIC_EPS',
    'NETCASH_OPERATE',
    'NETCASH_INVEST',
    'NETCASH_FINANCE',
    '营业额',
    '营运收入',
    '股东应占溢利',
    '每股基本盈利',
    '经营业务现金净额',
    '投资业务现金净额',
    '融资业务现金净额',
  ]).has(key);
}

function addTtmFields(rows: Row[]): Row[] {
  const byPeriod = new Map(rows.map((row) => [String(row.REPORT_DATE ?? row['报告期']).slice(0, 10), row]));
  for (const row of rows) {
    const period = dateKey(row.REPORT_DATE ?? row['报告期']);
    if (!period) continue;
    const [year, month, day] = dateTuple(period);
    const prevAnnual = byPeriod.get(`${year - 1}-12-31`);
    const prevSame = byPeriod.get(`${year - 1}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
    for (const [key, value] of Object.entries({ ...row })) {
      if (!isFlowKey(key)) continue;
      const current = toNumber(value);
      if (current === null) continue;
      const ttmKey = /^[A-Z_]+$/.test(key) ? `${key}_TTM` : `${key}TTM`;
      if (month === 12 && day === 31) {
        row[ttmKey] = current;
        continue;
      }
      const prevAnnualValue = prevAnnual ? toNumber(prevAnnual[key]) : null;
      const prevSameValue = prevSame ? toNumber(prevSame[key]) : null;
      if (prevAnnualValue !== null && prevSameValue !== null) row[ttmKey] = current + prevAnnualValue - prevSameValue;
    }
  }
  return rows;
}

function statementRecord(row: Row, normalized: GreaterChinaTicker): Row {
  const totalRevenue = firstNumber(row, ['TOTAL_OPERATE_INCOME', '营业额']);
  const operatingRevenue = firstNumber(row, ['OPERATE_INCOME', '营运收入']);
  const revenue = totalRevenue ?? operatingRevenue;
  const netProfit = firstNumber(row, ['PARENT_NETPROFIT', 'NETPROFIT', '股东应占溢利']);
  const totalAssets = firstNumber(row, ['TOTAL_ASSETS', '总资产']);
  const totalLiabilities = firstNumber(row, ['TOTAL_LIABILITIES', '总负债']);
  let totalEquity = firstNumber(row, ['TOTAL_PARENT_EQUITY', 'TOTAL_EQUITY', '净资产', '总权益', '股东权益']);
  if (totalEquity === null) {
    const assets = toNumber(totalAssets);
    const liabilities = toNumber(totalLiabilities);
    if (assets !== null && liabilities !== null) totalEquity = assets - liabilities;
  }

  const operatingCashFlow = firstNumber(row, ['NETCASH_OPERATE', '经营业务现金净额']);
  const netcashInvest = firstNumber(row, ['NETCASH_INVEST', '投资业务现金净额']);
  const op = toNumber(operatingCashFlow);
  const inv = toNumber(netcashInvest);
  const freeCashFlow = op === null || inv === null ? null : op + inv;

  const operatingCashFlowTtm = firstNumber(row, ['NETCASH_OPERATE_TTM', '经营业务现金净额TTM']);
  const netcashInvestTtm = firstNumber(row, ['NETCASH_INVEST_TTM', '投资业务现金净额TTM']);
  const opTtm = toNumber(operatingCashFlowTtm);
  const invTtm = toNumber(netcashInvestTtm);
  const freeCashFlowTtm = opTtm === null || invTtm === null ? firstNumber(row, ['FREE_CASH_FLOW_TTM']) : opTtm + invTtm;

  return {
    ticker: normalized.ticker,
    market: normalized.market,
    report_period: dateKey(row.REPORT_DATE ?? row['报告期']),
    currency: firstValue(row, ['CURRENCY', '币种']) ?? (normalized.market === 'HK' ? 'REPORTED' : normalized.currency),
    income_statement: {
      revenue,
      total_revenue: totalRevenue,
      operating_revenue: operatingRevenue,
      operating_cost: firstNumber(row, ['OPERATE_COST', '营运支出']),
      selling_expense: firstNumber(row, ['SALE_EXPENSE', '销售及分销费用']),
      management_expense: firstNumber(row, ['MANAGE_EXPENSE', '行政开支']),
      finance_expense: firstNumber(row, ['FINANCE_EXPENSE', '融资成本']),
      research_expense: firstNumber(row, ['RESEARCH_EXPENSE']),
      operating_profit: firstNumber(row, ['OPERATE_PROFIT', '经营溢利']),
      net_profit: netProfit,
      deducted_net_profit: firstNumber(row, ['DEDUCT_PARENT_NETPROFIT']),
      eps: firstNumber(row, ['BASIC_EPS', '每股基本盈利']),
    },
    balance_sheet: {
      total_assets: totalAssets,
      current_assets: firstNumber(row, ['TOTAL_CURRENT_ASSETS', '流动资产合计']),
      noncurrent_assets: firstNumber(row, ['TOTAL_NONCURRENT_ASSETS', '非流动资产合计']),
      cash: firstNumber(row, ['MONETARYFUNDS', '现金及等价物']),
      accounts_receivable: firstNumber(row, ['ACCOUNTS_RECE', '应收帐款']),
      inventory: firstNumber(row, ['INVENTORY', '存货']),
      fixed_assets: firstNumber(row, ['FIXED_ASSET', '物业厂房及设备']),
      total_liabilities: totalLiabilities,
      current_liabilities: firstNumber(row, ['TOTAL_CURRENT_LIAB', '流动负债合计']),
      noncurrent_liabilities: firstNumber(row, ['TOTAL_NONCURRENT_LIAB', '非流动负债合计']),
      equity: totalEquity,
      share_capital: firstNumber(row, ['SHARE_CAPITAL', '股本', '已发行股本']),
    },
    cash_flow_statement: {
      operating_cash_flow: operatingCashFlow,
      investing_cash_flow: netcashInvest,
      financing_cash_flow: firstNumber(row, ['NETCASH_FINANCE', '融资业务现金净额']),
      ending_cash: firstNumber(row, ['END_CCE', 'END_CASH', '期末现金']),
      free_cash_flow: freeCashFlow,
    },
    derived_metrics: {
      roe: ratio(netProfit, totalEquity),
      debt_ratio: ratio(totalLiabilities, totalAssets),
      cash_flow_quality: ratio(operatingCashFlow, netProfit),
    },
    ttm_metrics: {
      revenue: firstNumber(row, ['TOTAL_OPERATE_INCOME_TTM', 'OPERATE_INCOME_TTM', '营业额TTM', '营运收入TTM']),
      net_profit: firstNumber(row, ['PARENT_NETPROFIT_TTM', 'NETPROFIT_TTM', '股东应占溢利TTM']),
      operating_cash_flow: operatingCashFlowTtm,
      investing_cash_flow: netcashInvestTtm,
      financing_cash_flow: firstNumber(row, ['NETCASH_FINANCE_TTM', '融资业务现金净额TTM']),
      free_cash_flow: freeCashFlowTtm,
      eps: firstNumber(row, ['BASIC_EPS_TTM', '每股基本盈利TTM']),
      roe: ratio(firstNumber(row, ['PARENT_NETPROFIT_TTM', 'NETPROFIT_TTM', '股东应占溢利TTM']), totalEquity),
      cash_flow_quality: ratio(operatingCashFlowTtm, firstNumber(row, ['PARENT_NETPROFIT_TTM', 'NETPROFIT_TTM', '股东应占溢利TTM'])),
    },
  };
}

function mergeRowsByPeriod(...rowGroups: Row[][]): Row[] {
  const byPeriod = new Map<string, Row>();
  for (const rows of rowGroups) {
    for (const row of rows) {
      const period = dateKey(row.REPORT_DATE ?? row['报告期']);
      if (!period) continue;
      byPeriod.set(period, { ...(byPeriod.get(period) ?? { REPORT_DATE: period }), ...row, REPORT_DATE: period });
    }
  }
  return [...byPeriod.values()].sort((a, b) => periodSortValue(b) - periodSortValue(a));
}

function pivotHkLongRows(rows: Row[]): Row[] {
  const byPeriod = new Map<string, Row>();
  for (const row of rows) {
    const period = dateKey(row.REPORT_DATE ?? row['报告期']);
    const item = row.STD_ITEM_NAME;
    if (!period || item === null || item === undefined) continue;
    const target = byPeriod.get(period) ?? { REPORT_DATE: period };
    target[String(item)] = row.AMOUNT;
    byPeriod.set(period, target);
  }
  return [...byPeriod.values()].sort((a, b) => periodSortValue(b) - periodSortValue(a));
}

function limitRows(rows: Row[], limit: number, referenceDate?: string): Row[] {
  const filtered = referenceDate
    ? rows.filter((row) => String(row.REPORT_DATE ?? row['报告期'] ?? row.report_period ?? '').slice(0, 10) <= referenceDate)
    : rows;
  return filtered.slice(0, limit);
}

function formatProfileText(profile: unknown): string {
  if (Array.isArray(profile)) {
    if (profile.length === 1 && isRow(profile[0])) {
      return Object.entries(profile[0]).filter(([, value]) => value !== null && value !== undefined && value !== '').map(([key, value]) => `${key}: ${value}`).join('\n');
    }
    return profile.slice(0, 60).filter(isRow).map((row) => {
      if ('item' in row && 'value' in row) return `${row.item}: ${row.value}`;
      return Object.entries(row).filter(([, value]) => value !== null && value !== undefined && value !== '').map(([key, value]) => `${key}: ${value}`).join(', ');
    }).join('\n');
  }
  if (isRow(profile)) {
    return Object.entries(profile).filter(([, value]) => value !== null && value !== undefined && value !== '').map(([key, value]) => `${key}: ${value}`).join('\n');
  }
  return String(profile || 'No profile available.');
}

async function actionProfile(args: ChinaFinanceWorkerArgs, normalized: GreaterChinaTicker): Promise<ChinaFinanceWorkerOk> {
  const warnings: string[] = [];
  const profile = normalized.market === 'HK'
    ? await hkCompanyProfile(normalized, warnings)
    : await aShareProfile(normalized, warnings);
  return ok({
    ticker: normalized.ticker,
    market: normalized.market,
    profile: formatProfileText(profile),
    raw_profile: profile,
  }, 'eastmoney/company_profile', warnings);
}

async function actionStatements(args: ChinaFinanceWorkerArgs, normalized: GreaterChinaTicker): Promise<ChinaFinanceWorkerOk> {
  const limit = Number(args.limit ?? 20);
  const warnings: string[] = [];
  const sourceLimit = Math.max(limit + 4, 20);
  const rows = normalized.market === 'HK'
    ? await fetchHkStatementRows(normalized, sourceLimit, warnings)
    : await fetchAShareStatementRows(normalized, sourceLimit, warnings);
  const records = limitRows(rows, limit, args.reference_date).map((row) => statementRecord(row, normalized));
  return ok(records, 'eastmoney/financial_statements', warnings);
}

async function actionMetrics(args: ChinaFinanceWorkerArgs, normalized: GreaterChinaTicker): Promise<ChinaFinanceWorkerOk> {
  const limit = Number(args.limit ?? 20);
  const warnings: string[] = [];
  const sourceLimit = Math.max(limit + 8, 24);
  const rows = normalized.market === 'HK'
    ? await fetchHkStatementRows(normalized, sourceLimit, warnings)
    : await fetchAShareStatementRows(normalized, sourceLimit, warnings);
  let statements = limitRows(rows, sourceLimit, args.reference_date).map((row) => statementRecord(row, normalized));
  if (statements.length) {
    const latestPeriod = String(statements[0]?.report_period ?? '');
    const monthDay = latestPeriod.length >= 10 ? latestPeriod.slice(5, 10) : '';
    const sameCadence = statements.filter((row) => String(row.report_period ?? '').slice(5, 10) === monthDay);
    if (sameCadence.length) statements = sameCadence;
  }
  const records = statements.slice(0, limit).map(metricToRecord);

  if (normalized.market === 'HK') {
    const indicator = await hkFinancialIndicators(normalized.code, warnings);
    if (indicator.length && records.length) records[0]!.current_market_indicators = indicator[0];
  } else {
    const abstract = await aShareAbstract(normalized.code, warnings);
    const byPeriod = new Map(abstract.map((row) => [String(row['报告期']).slice(0, 10), row]));
    for (const record of records) {
      const period = String(record.report_date ?? '').slice(0, 10);
      if (byPeriod.has(period)) record.source_abstract = byPeriod.get(period);
    }
  }

  return ok({ records, summary: metricsSummary(records) }, 'direct/financial_metrics', warnings);
}

function dataframePayload(rows: Row[]): Row {
  const columns = rows.length ? Object.keys(rows[0]!) : [];
  return { columns, data: rows.map((row) => columns.map((column) => row[column])) };
}

async function actionDividends(args: ChinaFinanceWorkerArgs, normalized: GreaterChinaTicker): Promise<ChinaFinanceWorkerOk> {
  const warnings: string[] = [];
  const rows = normalized.market === 'HK'
    ? await hkDividends(normalized.code, warnings)
    : await aShareDividends(normalized.code, warnings);
  const source = normalized.market === 'HK' ? 'eastmoney/hk_dividend' : 'cninfo/dividend';
  return ok({ ticker: normalized.ticker, market: normalized.market, raw: rows, parsed: dataframePayload(rows) }, source, warnings);
}

function periodToSource(period: string): string {
  return ({
    '1m': '近一月',
    '3m': '近三月',
    '6m': '近六月',
    '1y': '近一年',
    '3y': '近三年',
    '5y': '近五年',
    all: '全部',
  } as Record<string, string>)[period] ?? '近一年';
}

function mergeValuationSeries(series: Record<string, Row[]>): Row {
  const merged = new Map<string, Row>();
  for (const [field, rows] of Object.entries(series)) {
    for (const row of rows) {
      const day = dateKey(row.date ?? row['日期']);
      if (!day) continue;
      const target = merged.get(day) ?? { date: day };
      target[field] = toNumber(row.value ?? row['值']);
      merged.set(day, target);
    }
  }
  const dates = [...merged.keys()].sort();
  return {
    dates,
    market_cap: dates.map((day) => merged.get(day)?.market_cap ?? null),
    pe_ttm: dates.map((day) => merged.get(day)?.pe_ttm ?? null),
    pb: dates.map((day) => merged.get(day)?.pb ?? null),
    ps_ttm: dates.map((day) => merged.get(day)?.ps_ttm ?? null),
  };
}

async function actionValuationHistory(args: ChinaFinanceWorkerArgs, normalized: GreaterChinaTicker): Promise<ChinaFinanceWorkerOk> {
  const period = periodToSource(String(args.period ?? '1y'));
  const warnings: string[] = [];
  if (normalized.market === 'HK') {
    const snapshot = await hkValuationSnapshot(normalized.code, warnings);
    warnings.push('HK historical valuation series is unavailable for this ticker; returning current valuation snapshot.');
    return ok({
      ticker: normalized.ticker,
      market: 'HK',
      snapshot_date: new Date().toISOString().slice(0, 10),
      snapshot: snapshot[0] ?? null,
    }, 'eastmoney/hk_valuation_snapshot', warnings);
  }

  const indicators = {
    market_cap: '总市值',
    pe_ttm: '市盈率(TTM)',
    pb: '市净率',
    ps_ttm: '市销率(TTM)',
  };
  const series: Record<string, Row[]> = {};
  for (const [field, indicator] of Object.entries(indicators)) {
    const rows = await baiduValuation(normalized.code, indicator, period, warnings);
    if (rows.length) series[field] = rows;
  }
  return ok(mergeValuationSeries(series), 'baidu/valuation', warnings);
}

const ACTIONS: Record<ChinaFinanceAction, (args: ChinaFinanceWorkerArgs, normalized: GreaterChinaTicker) => Promise<ChinaFinanceWorkerOk>> = {
  company_profile: actionProfile,
  financial_statements: actionStatements,
  financial_metrics: actionMetrics,
  dividends: actionDividends,
  valuation_history: actionValuationHistory,
};

export async function invokeChinaFinanceWorker<T = unknown>(
  action: ChinaFinanceAction,
  args: ChinaFinanceWorkerArgs,
  options?: { timeoutMs?: number },
): Promise<ChinaFinanceWorkerOk<T>> {
  const normalized = normalizeGreaterChinaTicker(args.ticker);
  const actionFn = ACTIONS[action];
  if (!actionFn) throw new Error(`Unknown China finance action '${action}'`);

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    actionFn(args, normalized),
    new Promise<ChinaFinanceWorkerOk>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`China finance request timed out after ${timeoutMs / 1000}s`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  return result as ChinaFinanceWorkerOk<T>;
}
