import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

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

const HK_RE = /^(?:HK)?\d{4,5}$|^\d{4,5}\.HK$/i;
const A_SHARE_RE = /^(?:SH|SZ|BJ)?\d{6}$|^\d{6}\.(?:SH|SZ|SS|BJ)$/i;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CONDA_ENV = 'invest-agent';

function expandHome(path: string): string {
  return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path;
}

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

export function getChinaFinanceWorkerPath(): string {
  return fileURLToPath(new URL('../../../scripts/china_finance_worker.py', import.meta.url));
}

export function getWebGeminiHedgePath(): string {
  return expandHome(process.env.WEB_GEMINI_HEDGE_PATH || '~/projects/personal/web-gemini-hedge');
}

export function parseChinaFinanceWorkerOutput(stdout: string): ChinaFinanceWorkerResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { ok: false, error: 'China finance worker returned no output' };
  }

  const candidates = [
    trimmed,
    ...trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('{') && line.endsWith('}'))
      .reverse(),
  ];

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as ChinaFinanceWorkerResult;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
        continue;
      }
      return parsed;
    } catch {
      // Try the next candidate; conda/AkShare may prepend progress output.
    }
  }

  try {
    JSON.parse(trimmed);
    return { ok: false, error: 'China finance worker returned an invalid payload', detail: trimmed.slice(0, 1000) };
  } catch (error) {
    return {
      ok: false,
      error: 'Failed to parse China finance worker output',
      detail: error instanceof Error ? `${error.message}\n${trimmed.slice(0, 1000)}` : trimmed.slice(0, 1000),
    };
  }
}

export function resolvePythonCommand(): { command: string; argsPrefix: string[]; label: string } {
  if (process.env.PYTHON_BIN) {
    return { command: process.env.PYTHON_BIN, argsPrefix: [], label: process.env.PYTHON_BIN };
  }

  const condaEnv = process.env.CHINA_FINANCE_CONDA_ENV || DEFAULT_CONDA_ENV;
  const condaBin = process.env.CONDA_BIN || 'conda';
  return {
    command: condaBin,
    argsPrefix: ['run', '-n', condaEnv, 'python'],
    label: `${condaBin} run -n ${condaEnv} python`,
  };
}

export async function invokeChinaFinanceWorker<T = unknown>(
  action: ChinaFinanceAction,
  args: ChinaFinanceWorkerArgs,
  options?: { timeoutMs?: number },
): Promise<ChinaFinanceWorkerOk<T>> {
  normalizeGreaterChinaTicker(args.ticker);

  const workerPath = getChinaFinanceWorkerPath();
  if (!existsSync(workerPath)) {
    throw new Error(`China finance worker not found at ${workerPath}`);
  }

  const python = resolvePythonCommand();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const payload = JSON.stringify({ action, ...args });

  const result = await new Promise<ChinaFinanceWorkerResult<T>>((resolveResult) => {
    const child = spawn(python.command, [...python.argsPrefix, workerPath, payload], {
      env: {
        ...process.env,
        WEB_GEMINI_HEDGE_PATH: getWebGeminiHedgePath(),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolveResult({
        ok: false,
        error: `China finance worker timed out after ${timeoutMs / 1000}s`,
        detail: stderr.slice(-2000),
      });
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolveResult({ ok: false, error: `Failed to start ${python.label}: ${error.message}`, detail: stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const parsed = parseChinaFinanceWorkerOutput(stdout);
      if (!parsed.ok && stderr) {
        parsed.detail = `${parsed.detail ?? ''}\n${stderr}`.trim();
      }
      if (code !== 0 && parsed.ok) {
        resolveResult({ ok: false, error: `China finance worker exited with code ${code}`, detail: stderr });
        return;
      }
      resolveResult(parsed as ChinaFinanceWorkerResult<T>);
    });
    child.stdin.end();
  });

  if (!result.ok) {
    throw new Error(result.detail ? `${result.error}: ${result.detail}` : result.error);
  }

  return result;
}
