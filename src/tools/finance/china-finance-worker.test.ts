import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import {
  getChinaFinanceWorkerPath,
  invokeChinaFinanceWorker,
  normalizeGreaterChinaTicker,
  parseChinaFinanceWorkerOutput,
  resolvePythonCommand,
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

describe('parseChinaFinanceWorkerOutput', () => {
  test('parses successful worker payloads', () => {
    expect(parseChinaFinanceWorkerOutput('{"ok":true,"data":{"x":1},"source":"fixture"}')).toEqual({
      ok: true,
      data: { x: 1 },
      source: 'fixture',
    });
  });

  test('normalizes malformed output into an error payload', () => {
    const parsed = parseChinaFinanceWorkerOutput('not json');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain('Failed to parse');
    }
  });

  test('parses the final JSON line when conda emits progress noise', () => {
    expect(parseChinaFinanceWorkerOutput('progress\n{"ok":true,"data":{"x":1},"source":"fixture"}\n')).toEqual({
      ok: true,
      data: { x: 1 },
      source: 'fixture',
    });
  });
});

describe('resolvePythonCommand', () => {
  test('defaults to the invest-agent conda environment', () => {
    const originalPython = process.env.PYTHON_BIN;
    const originalCondaEnv = process.env.CHINA_FINANCE_CONDA_ENV;
    const originalCondaBin = process.env.CONDA_BIN;
    delete process.env.PYTHON_BIN;
    delete process.env.CHINA_FINANCE_CONDA_ENV;
    delete process.env.CONDA_BIN;

    expect(resolvePythonCommand()).toEqual({
      command: 'conda',
      argsPrefix: ['run', '-n', 'invest-agent', 'python'],
      label: 'conda run -n invest-agent python',
    });

    if (originalPython === undefined) delete process.env.PYTHON_BIN;
    else process.env.PYTHON_BIN = originalPython;
    if (originalCondaEnv === undefined) delete process.env.CHINA_FINANCE_CONDA_ENV;
    else process.env.CHINA_FINANCE_CONDA_ENV = originalCondaEnv;
    if (originalCondaBin === undefined) delete process.env.CONDA_BIN;
    else process.env.CONDA_BIN = originalCondaBin;
  });

  test('lets PYTHON_BIN override conda', () => {
    const originalPython = process.env.PYTHON_BIN;
    process.env.PYTHON_BIN = '/tmp/python';
    expect(resolvePythonCommand()).toEqual({
      command: '/tmp/python',
      argsPrefix: [],
      label: '/tmp/python',
    });
    if (originalPython === undefined) delete process.env.PYTHON_BIN;
    else process.env.PYTHON_BIN = originalPython;
  });
});

describe('getChinaFinanceWorkerPath', () => {
  test('points at the in-repo AkShare worker', () => {
    expect(getChinaFinanceWorkerPath()).toEndWith('scripts/china_finance_worker.py');
  });
});

const hasPython3 = spawnSync('python3', ['--version']).status === 0;
const fixtureTest = hasPython3 ? test : test.skip;

describe('invokeChinaFinanceWorker with mocked AkShare', () => {
  fixtureTest('merges A-share statements and pivots HK long tables with a mocked AkShare module', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dexter-akshare-'));
    const originalPython = process.env.PYTHON_BIN;
    const originalPythonPath = process.env.PYTHONPATH;
    writeFileSync(join(tmp, 'akshare.py'), `
def stock_profit_sheet_by_report_em(symbol):
    return [{"REPORT_DATE":"2026-03-31","CURRENCY":"CNY","TOTAL_OPERATE_INCOME":54702912385.23,"OPERATE_INCOME":53909252220.51,"PARENT_NETPROFIT":27242512886.45,"BASIC_EPS":21.76}]
def stock_balance_sheet_by_report_em(symbol):
    return [{"REPORT_DATE":"2026-03-31","TOTAL_ASSETS":319918844905.58,"TOTAL_LIABILITIES":38782958469.89,"TOTAL_PARENT_EQUITY":270894035676.27}]
def stock_cash_flow_sheet_by_report_em(symbol):
    return [{"REPORT_DATE":"2026-03-31","NETCASH_OPERATE":26909891269.13,"NETCASH_INVEST":25638946497.35}]
def stock_financial_hk_report_em(stock, symbol, indicator):
    if symbol == "利润表":
        return [{"REPORT_DATE":"2025-12-31","STD_ITEM_NAME":"营业额","AMOUNT":743689000000},{"REPORT_DATE":"2025-12-31","STD_ITEM_NAME":"股东应占溢利","AMOUNT":224842000000}]
    if symbol == "资产负债表":
        return [{"REPORT_DATE":"2025-12-31","STD_ITEM_NAME":"总资产","AMOUNT":2038986000000},{"REPORT_DATE":"2025-12-31","STD_ITEM_NAME":"总负债","AMOUNT":797921000000}]
    return [{"REPORT_DATE":"2025-12-31","STD_ITEM_NAME":"经营业务现金净额","AMOUNT":303052000000},{"REPORT_DATE":"2025-12-31","STD_ITEM_NAME":"投资业务现金净额","AMOUNT":-205732000000}]
`);

    try {
      process.env.PYTHON_BIN = 'python3';
      process.env.PYTHONPATH = tmp;
      const aShare = await invokeChinaFinanceWorker<{ income_statement: { revenue: number } }[]>(
        'financial_statements',
        { ticker: '600519.SH', limit: 1 },
        { timeoutMs: 10_000 },
      );
      const hk = await invokeChinaFinanceWorker<{ income_statement: { revenue: number }, balance_sheet: { total_liabilities: number } }[]>(
        'financial_statements',
        { ticker: 'HK00700', limit: 1 },
        { timeoutMs: 10_000 },
      );

      expect(aShare.source).toBe('akshare/financial_statements');
      expect(aShare.data[0].income_statement.revenue).toBe(54702912385.23);
      expect(hk.data[0].income_statement.revenue).toBe(743689000000);
      expect(hk.data[0].balance_sheet.total_liabilities).toBe(797921000000);
    } finally {
      if (originalPython === undefined) delete process.env.PYTHON_BIN;
      else process.env.PYTHON_BIN = originalPython;
      if (originalPythonPath === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = originalPythonPath;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
