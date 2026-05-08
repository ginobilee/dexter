import { describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  invokeChinaFinanceWorker,
  normalizeGreaterChinaTicker,
  type GreaterChinaTicker,
} from './china-finance-worker.js';

describe('normalizeGreaterChinaTicker', () => {
  test.each<[string, GreaterChinaTicker]>([
    ['600519', { ticker: 'SH600519', code: '600519', market: 'SH', currency: 'CNY' }],
    ['600519.SH', { ticker: 'SH600519', code: '600519', market: 'SH', currency: 'CNY' }],
    ['000001.SZ', { ticker: 'SZ000001', code: '000001', market: 'SZ', currency: 'CNY' }],
    ['HK00700', { ticker: 'HK00700', code: '00700', market: 'HK', currency: 'HKD' }],
    ['00700', { ticker: 'HK00700', code: '00700', market: 'HK', currency: 'HKD' }],
    ['0700.HK', { ticker: 'HK00700', code: '00700', market: 'HK', currency: 'HKD' }],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeGreaterChinaTicker(input)).toEqual(expected);
  });

  test('rejects unsupported tickers', () => {
    expect(() => normalizeGreaterChinaTicker('AAPL')).toThrow('Invalid A/H ticker');
  });
});

function writeFixture(dir: string, label: string, payload: unknown) {
  const safe = label.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '');
  writeFileSync(join(dir, `${safe}.json`), JSON.stringify(payload));
}

describe('invokeChinaFinanceWorker with mocked direct TypeScript sources', () => {
  test('merges A-share statements and pivots HK long tables from source fixtures', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dexter-china-finance-'));
    const originalFixtureDir = process.env.CHINA_FINANCE_FIXTURE_DIR;

    writeFixture(tmp, 'eastmoney_a_company_type_SH600519', '<input id="hidctype" value="4" />');
    for (const prefix of ['lrb', 'zcfzb', 'xjllb']) {
      writeFixture(tmp, `eastmoney_a_${prefix}_dates_SH600519`, { data: [{ REPORT_DATE: '2026-03-31' }] });
    }
    writeFixture(tmp, 'eastmoney_a_lrb_rows_SH600519_2026-03-31', {
      data: [{
        REPORT_DATE: '2026-03-31',
        CURRENCY: 'CNY',
        TOTAL_OPERATE_INCOME: 54702912385.23,
        OPERATE_INCOME: 53909252220.51,
        PARENT_NETPROFIT: 27242512886.45,
        BASIC_EPS: 21.76,
      }],
    });
    writeFixture(tmp, 'eastmoney_a_zcfzb_rows_SH600519_2026-03-31', {
      data: [{
        REPORT_DATE: '2026-03-31',
        TOTAL_ASSETS: 319918844905.58,
        TOTAL_LIABILITIES: 38782958469.89,
        TOTAL_PARENT_EQUITY: 270894035676.27,
      }],
    });
    writeFixture(tmp, 'eastmoney_a_xjllb_rows_SH600519_2026-03-31', {
      data: [{
        REPORT_DATE: '2026-03-31',
        NETCASH_OPERATE: 26909891269.13,
        NETCASH_INVEST: 25638946497.35,
      }],
    });

    writeFixture(tmp, 'eastmoney_hk_report_summary_00700', {
      result: { data: [{ REPORT_LIST: [{ REPORT_DATE: '2025-12-31' }] }] },
    });
    const dateHash = createHash('md5').update('2025-12-31').digest('hex').slice(0, 8);
    writeFixture(tmp, `eastmoney_hk_RPT_HKF10_FN_INCOME_PC_00700_${dateHash}`, {
      result: {
        data: [
          { REPORT_DATE: '2025-12-31', STD_ITEM_NAME: '营业额', AMOUNT: 743689000000 },
          { REPORT_DATE: '2025-12-31', STD_ITEM_NAME: '股东应占溢利', AMOUNT: 224842000000 },
        ],
      },
    });
    writeFixture(tmp, `eastmoney_hk_RPT_HKF10_FN_BALANCE_PC_00700_${dateHash}`, {
      result: {
        data: [
          { REPORT_DATE: '2025-12-31', STD_ITEM_NAME: '总资产', AMOUNT: 2038986000000 },
          { REPORT_DATE: '2025-12-31', STD_ITEM_NAME: '总负债', AMOUNT: 797921000000 },
        ],
      },
    });
    writeFixture(tmp, `eastmoney_hk_RPT_HKF10_FN_CASHFLOW_PC_00700_${dateHash}`, {
      result: {
        data: [
          { REPORT_DATE: '2025-12-31', STD_ITEM_NAME: '经营业务现金净额', AMOUNT: 303052000000 },
          { REPORT_DATE: '2025-12-31', STD_ITEM_NAME: '投资业务现金净额', AMOUNT: -205732000000 },
        ],
      },
    });

    try {
      process.env.CHINA_FINANCE_FIXTURE_DIR = tmp;
      const aShare = await invokeChinaFinanceWorker<{ income_statement: { revenue: number }, ttm_metrics: { revenue: number | null } }[]>(
        'financial_statements',
        { ticker: '600519.SH', limit: 1 },
        { timeoutMs: 10_000 },
      );
      const hk = await invokeChinaFinanceWorker<{ income_statement: { revenue: number }, balance_sheet: { total_liabilities: number } }[]>(
        'financial_statements',
        { ticker: 'HK00700', limit: 1 },
        { timeoutMs: 10_000 },
      );

      expect(aShare.source).toBe('eastmoney/financial_statements');
      expect(aShare.data[0].income_statement.revenue).toBe(54702912385.23);
      expect(aShare.data[0].ttm_metrics.revenue).toBeNull();
      expect(hk.data[0].income_statement.revenue).toBe(743689000000);
      expect(hk.data[0].balance_sheet.total_liabilities).toBe(797921000000);
    } finally {
      if (originalFixtureDir === undefined) delete process.env.CHINA_FINANCE_FIXTURE_DIR;
      else process.env.CHINA_FINANCE_FIXTURE_DIR = originalFixtureDir;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
