import { describe, expect, test } from 'bun:test';
import {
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
