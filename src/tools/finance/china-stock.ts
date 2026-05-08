import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const EASTMONEY_QUOTE_URL = 'https://push2.eastmoney.com/api/qt/stock/get';
const EASTMONEY_KLINE_URL = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';

const A_SHARE_CODE_RE = /^(?:SH|SZ)?\d{6}$|^\d{6}\.(?:SH|SZ|SS)$/i;

interface EastmoneyResponse<T> {
  rc: number;
  data?: T;
}

interface EastmoneyQuote {
  f43?: number;
  f44?: number;
  f45?: number;
  f46?: number;
  f47?: number;
  f48?: number;
  f57?: string;
  f58?: string;
  f60?: number;
  f116?: number;
  f117?: number;
  f162?: number;
  f167?: number;
  f168?: number;
  f169?: number;
  f170?: number;
}

interface EastmoneyKlines {
  code?: string;
  market?: number;
  name?: string;
  klines?: string[];
}

interface ChinaStockIdentifier {
  code: string;
  market: 'SH' | 'SZ';
  secid: string;
}

function isMissingValue(value: unknown): boolean {
  return value === undefined || value === null || value === '-' || value === '--';
}

function scaledNumber(value: unknown, divisor = 100): number | null {
  if (isMissingValue(value)) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num / divisor : null;
}

function rawNumber(value: unknown): number | null {
  if (isMissingValue(value)) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function eastmoneyMarketId(code: string): '0' | '1' {
  return code.startsWith('6') || code.startsWith('9') ? '1' : '0';
}

export function normalizeChinaStockIdentifier(input: string): ChinaStockIdentifier {
  const raw = input.trim().toUpperCase();
  if (!A_SHARE_CODE_RE.test(raw)) {
    throw new Error(
      `Invalid A-share ticker '${input}'. Use formats like 600519, SH600519, 600519.SH, 000001, SZ000001, or 000001.SZ.`,
    );
  }

  let code = raw.replace(/^(SH|SZ)/, '').replace(/\.(SH|SZ|SS)$/, '');
  if (!/^\d{6}$/.test(code)) {
    throw new Error(`Invalid A-share ticker '${input}'. Expected a 6-digit stock code.`);
  }

  const explicitMarket = raw.startsWith('SH') || raw.endsWith('.SH') || raw.endsWith('.SS')
    ? 'SH'
    : raw.startsWith('SZ') || raw.endsWith('.SZ')
      ? 'SZ'
      : undefined;
  const inferredMarket: 'SH' | 'SZ' = eastmoneyMarketId(code) === '1' ? 'SH' : 'SZ';
  const market = explicitMarket ?? inferredMarket;
  const marketId = market === 'SH' ? '1' : '0';

  return {
    code,
    market,
    secid: `${marketId}.${code}`,
  };
}

function toEastmoneyDate(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date '${date}'. Expected YYYY-MM-DD.`);
  }
  return date.replaceAll('-', '');
}

async function fetchEastmoney<T>(
  baseUrl: string,
  params: Record<string, string>,
): Promise<{ data: T; url: string }> {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`[Eastmoney] request failed: ${response.status} ${response.statusText}`);
  }

  const json = await response.json() as EastmoneyResponse<T>;
  if (json.rc !== 0 || !json.data) {
    throw new Error(`[Eastmoney] request failed with rc=${json.rc}`);
  }

  return { data: json.data, url: url.toString() };
}

const ChinaStockPriceInputSchema = z.object({
  ticker: z
    .string()
    .describe("A-share stock code. Examples: '600519', 'SH600519', '600519.SH', '000001', 'SZ000001', '000001.SZ'."),
});

export const getChinaStockPrice = new DynamicStructuredTool({
  name: 'get_china_stock_price',
  description:
    'Fetches the latest quote for an A-share stock from Eastmoney, including price, high/low, volume, turnover, market cap, P/E and P/B. Supports Shanghai and Shenzhen tickers.',
  schema: ChinaStockPriceInputSchema,
  func: async (input) => {
    const id = normalizeChinaStockIdentifier(input.ticker);
    const { data, url } = await fetchEastmoney<EastmoneyQuote>(EASTMONEY_QUOTE_URL, {
      secid: id.secid,
      fields: 'f43,f44,f45,f46,f47,f48,f57,f58,f60,f116,f117,f162,f167,f168,f169,f170',
    });

    const snapshot = {
      ticker: `${id.code}.${id.market}`,
      code: id.code,
      market: id.market,
      name: data.f58,
      currency: 'CNY',
      price: scaledNumber(data.f43),
      close: scaledNumber(data.f43),
      previous_close: scaledNumber(data.f60),
      open: scaledNumber(data.f46),
      high: scaledNumber(data.f44),
      low: scaledNumber(data.f45),
      change: scaledNumber(data.f169),
      change_percent: scaledNumber(data.f170),
      volume: rawNumber(data.f47),
      turnover: rawNumber(data.f48),
      market_cap: rawNumber(data.f116),
      circulating_market_cap: rawNumber(data.f117),
      pe_ttm: scaledNumber(data.f162),
      pb: scaledNumber(data.f167),
      turnover_rate: scaledNumber(data.f168),
      source: 'Eastmoney',
    };

    return formatToolResult(snapshot, [url]);
  },
});

const ChinaStockPricesInputSchema = z.object({
  ticker: z
    .string()
    .describe("A-share stock code. Examples: '600519', 'SH600519', '600519.SH', '000001', 'SZ000001', '000001.SZ'."),
  interval: z
    .enum(['day', 'week', 'month'])
    .default('day')
    .describe("The time interval for A-share K-line data. Defaults to 'day'."),
  start_date: z.string().describe('Start date in YYYY-MM-DD format. Required.'),
  end_date: z.string().describe('End date in YYYY-MM-DD format. Required.'),
  adjust: z
    .enum(['none', 'qfq', 'hfq'])
    .default('qfq')
    .describe("Price adjustment. 'qfq' is forward-adjusted, 'hfq' is backward-adjusted, 'none' is unadjusted."),
});

function intervalToKlt(interval: z.infer<typeof ChinaStockPricesInputSchema>['interval']): string {
  switch (interval) {
    case 'week':
      return '102';
    case 'month':
      return '103';
    case 'day':
    default:
      return '101';
  }
}

function adjustToFqt(adjust: z.infer<typeof ChinaStockPricesInputSchema>['adjust']): string {
  switch (adjust) {
    case 'none':
      return '0';
    case 'hfq':
      return '2';
    case 'qfq':
    default:
      return '1';
  }
}

export function parseEastmoneyKline(line: string, ticker: string, name?: string): Record<string, unknown> {
  const [date, open, close, high, low, volume, amount, amplitude, changePercent, change, turnoverRate] = line.split(',');
  return {
    ticker,
    name,
    date,
    open: rawNumber(open),
    close: rawNumber(close),
    high: rawNumber(high),
    low: rawNumber(low),
    volume: rawNumber(volume),
    turnover: rawNumber(amount),
    amplitude: rawNumber(amplitude),
    change_percent: rawNumber(changePercent),
    change: rawNumber(change),
    turnover_rate: rawNumber(turnoverRate),
    currency: 'CNY',
    source: 'Eastmoney',
  };
}

export const getChinaStockPrices = new DynamicStructuredTool({
  name: 'get_china_stock_prices',
  description:
    'Retrieves historical A-share K-line price data from Eastmoney over a date range. Supports Shanghai and Shenzhen tickers.',
  schema: ChinaStockPricesInputSchema,
  func: async (input) => {
    const id = normalizeChinaStockIdentifier(input.ticker);
    const { data, url } = await fetchEastmoney<EastmoneyKlines>(EASTMONEY_KLINE_URL, {
      secid: id.secid,
      klt: intervalToKlt(input.interval),
      fqt: adjustToFqt(input.adjust),
      beg: toEastmoneyDate(input.start_date),
      end: toEastmoneyDate(input.end_date),
      fields1: 'f1,f2,f3,f4,f5,f6',
      fields2: 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61',
    });

    const ticker = `${id.code}.${id.market}`;
    const prices = (data.klines ?? []).map((line) => parseEastmoneyKline(line, ticker, data.name));
    return formatToolResult(prices, [url]);
  },
});
