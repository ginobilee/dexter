import { describe, expect, test } from 'bun:test';
import {
  formatChinaFinancialMetrics,
  formatChinaFinancialStatements,
  formatChinaValuationHistory,
} from './formatters.js';

describe('China finance formatters', () => {
  test('formats structured financial statements compactly', () => {
    const output = formatChinaFinancialStatements({
      source: 'fixture',
      data: [
        {
          ticker: 'SH600519',
          report_period: '2025-12-31',
          income_statement: { revenue: 1000, net_profit: 400 },
          balance_sheet: { total_assets: 3000, total_liabilities: 900 },
          cash_flow_statement: { operating_cash_flow: 500, free_cash_flow: 450 },
          derived_metrics: { roe: 0.2, debt_ratio: 0.3 },
        },
      ],
    });

    expect(output).toContain('SH600519 A/H Financial Statements');
    expect(output).toContain('reported-period/YTD statement figures');
    expect(output).toContain('| 2025-12-31 | 1.0K | 400 | 3.0K | 900 | 500 | 450 | 20.0% | 30.0% |');
  });

  test('does not display TTM revenue as reported-period revenue', () => {
    const output = formatChinaFinancialStatements([
      {
        ticker: 'SH600519',
        report_period: '2026-03-31',
        income_statement: { revenue: 54_702_912_385.23, net_profit: 27_242_512_886.45 },
        balance_sheet: { total_assets: 319_918_844_905.58, total_liabilities: 38_782_958_469.89 },
        cash_flow_statement: { operating_cash_flow: 26_909_891_269.13, free_cash_flow: 52_548_837_766.48 },
        derived_metrics: { roe: 0.1005652, debt_ratio: 0.1212275 },
        ttm_metrics: { revenue: 175_313_600_000 },
      },
    ]);

    expect(output).toContain('| 2026-03-31 | 54.7B | 27.2B | 319.9B | 38.8B | 26.9B | 52.5B | 10.1% | 12.1% |');
    expect(output).not.toContain('175.3B');
  });

  test('formats financial metrics with CAGR summary', () => {
    const output = formatChinaFinancialMetrics({
      source: 'fixture',
      data: {
        summary: { revenue_cagr: 0.12, net_profit_cagr: 0.2, eps_cagr: 0.1 },
        records: [
          {
            ticker: 'HK00700',
            report_date: '2025-12-31',
            revenue: 2000,
            net_profit: 500,
            earnings_per_share: 8.5,
            free_cash_flow: 300,
            derived_metrics: { roe: 0.18, debt_ratio: 0.25, cash_flow_quality: 0.6 },
          },
        ],
      },
    });

    expect(output).toContain('HK00700 A/H Financial Metrics');
    expect(output).toContain('Revenue CAGR 12.0%');
    expect(output).toContain('| 2025-12-31 | 2.0K | 500 | 8.5 | 18.0% | 25.0% | 60.0% | 300 |');
  });

  test('formats valuation history from worker result shape', () => {
    const output = formatChinaValuationHistory({
      source: 'fixture',
      data: {
        success: true,
        data: {
          dates: ['2026-01-05'],
          prices: [11.5],
          pe_ttm: [8.1],
          pb: [0.7],
          ps_ttm: [1.2],
          market_cap: [1000000000],
        },
      },
    });

    expect(output).toContain('A/H Valuation History');
    expect(output).toContain('| 2026-01-05 | ¥11.50 | 8.1 | 0.7 | 1.2 | 1.0B |');
  });

  test('formats HK valuation snapshots when history is unavailable', () => {
    const output = formatChinaValuationHistory({
      source: 'fixture',
      data: {
        ticker: 'HK00700',
        snapshot_date: '2026-05-07',
        snapshot: {
          '市盈率-TTM': 17.5,
          '市净率-MRQ': 3.4,
          '市销率-TTM': 5.2,
          '市现率-TTM': 13,
        },
      },
    });

    expect(output).toContain('A/H Valuation Snapshot');
    expect(output).toContain('| 2026-05-07 | 17.5 | 3.4 | 5.2 | 13 |');
  });
});
