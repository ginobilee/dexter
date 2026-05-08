import { describe, expect, test } from 'bun:test';
import { normalizeChinaStockIdentifier, parseEastmoneyKline } from './china-stock.js';

type ExpectedIdentifier = {
  code: string;
  market: 'SH' | 'SZ';
  secid: string;
};

describe('normalizeChinaStockIdentifier', () => {
  test.each<[string, ExpectedIdentifier]>([
    ['600519', { code: '600519', market: 'SH', secid: '1.600519' }],
    ['SH600519', { code: '600519', market: 'SH', secid: '1.600519' }],
    ['600519.SH', { code: '600519', market: 'SH', secid: '1.600519' }],
    ['600519.SS', { code: '600519', market: 'SH', secid: '1.600519' }],
    ['000001', { code: '000001', market: 'SZ', secid: '0.000001' }],
    ['SZ000001', { code: '000001', market: 'SZ', secid: '0.000001' }],
    ['000001.SZ', { code: '000001', market: 'SZ', secid: '0.000001' }],
    ['300750', { code: '300750', market: 'SZ', secid: '0.300750' }],
    ['688981', { code: '688981', market: 'SH', secid: '1.688981' }],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeChinaStockIdentifier(input)).toEqual(expected);
  });

  test('rejects non A-share tickers', () => {
    expect(() => normalizeChinaStockIdentifier('AAPL')).toThrow('Invalid A-share ticker');
  });
});

describe('parseEastmoneyKline', () => {
  test('parses daily kline rows into normalized fields', () => {
    expect(parseEastmoneyKline(
      '2026-01-05,1385.00,1426.00,1431.88,1385.00,70949,10018086372.00,3.40,3.54,48.82,0.57',
      '600519.SH',
      '贵州茅台',
    )).toEqual({
      ticker: '600519.SH',
      name: '贵州茅台',
      date: '2026-01-05',
      open: 1385,
      close: 1426,
      high: 1431.88,
      low: 1385,
      volume: 70949,
      turnover: 10018086372,
      amplitude: 3.4,
      change_percent: 3.54,
      change: 48.82,
      turnover_rate: 0.57,
      currency: 'CNY',
      source: 'Eastmoney',
    });
  });
});
