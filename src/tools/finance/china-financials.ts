import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { invokeChinaFinanceWorker } from './china-finance-worker.js';

const ChinaTickerSchema = z
  .string()
  .describe("A-share or HK ticker. Examples: '600519', '600519.SH', 'SH600519', '000001.SZ', 'HK00700', '00700', '0700.HK'.");

const LimitSchema = z
  .number()
  .int()
  .min(1)
  .max(80)
  .default(20)
  .describe('Maximum number of reporting periods or rows to return. Defaults to 20.');

const ReferenceDateSchema = z
  .string()
  .optional()
  .describe('Optional reference date in YYYY-MM-DD format. When provided, only data available on or before the date should be used.');

function wrapWorkerData(result: Awaited<ReturnType<typeof invokeChinaFinanceWorker>>) {
  return {
    data: result.data,
    source: result.source,
    warnings: result.warnings ?? [],
  };
}

export const getChinaCompanyProfile = new DynamicStructuredTool({
  name: 'get_china_company_profile',
  description:
    'Retrieves company profile and business description for China A-share or Hong Kong listed companies using the web-gemini-hedge AkShare bridge.',
  schema: z.object({
    ticker: ChinaTickerSchema,
  }),
  func: async (input) => {
    const result = await invokeChinaFinanceWorker('company_profile', input);
    return formatToolResult(wrapWorkerData(result), []);
  },
});

export const getChinaFinancialStatements = new DynamicStructuredTool({
  name: 'get_china_financial_statements',
  description:
    'Retrieves structured A/H financial statements including income statement, balance sheet, cash flow statement, and derived ROE/debt/cash-flow metrics.',
  schema: z.object({
    ticker: ChinaTickerSchema,
    limit: LimitSchema,
    reference_date: ReferenceDateSchema,
  }),
  func: async (input) => {
    const result = await invokeChinaFinanceWorker('financial_statements', input);
    return formatToolResult(wrapWorkerData(result), []);
  },
});

export const getChinaFinancialMetrics = new DynamicStructuredTool({
  name: 'get_china_financial_metrics',
  description:
    'Retrieves compact A/H financial metrics for deep research: revenue, profit, EPS, assets, liabilities, equity, cash flows, FCF, ROE, debt ratio, cash-flow quality, and CAGR summary.',
  schema: z.object({
    ticker: ChinaTickerSchema,
    limit: LimitSchema,
    reference_date: ReferenceDateSchema,
  }),
  func: async (input) => {
    const result = await invokeChinaFinanceWorker('financial_metrics', input);
    return formatToolResult(wrapWorkerData(result), []);
  },
});

export const getChinaDividends = new DynamicStructuredTool({
  name: 'get_china_dividends',
  description:
    'Retrieves dividend history for China A-share or Hong Kong listed companies using AkShare-backed web-gemini-hedge helpers.',
  schema: z.object({
    ticker: ChinaTickerSchema,
  }),
  func: async (input) => {
    const result = await invokeChinaFinanceWorker('dividends', input);
    return formatToolResult(wrapWorkerData(result), []);
  },
});

export const getChinaValuationHistory = new DynamicStructuredTool({
  name: 'get_china_valuation_history',
  description:
    'Retrieves historical valuation data for A/H stocks including PE, PB, PS/PCF, market cap, and price where available.',
  schema: z.object({
    ticker: ChinaTickerSchema,
    period: z
      .enum(['1m', '3m', '6m', '1y', '3y', '5y', 'all'])
      .default('1y')
      .describe("History period. Defaults to '1y'."),
  }),
  func: async (input) => {
    const result = await invokeChinaFinanceWorker('valuation_history', input);
    return formatToolResult(wrapWorkerData(result), []);
  },
});
