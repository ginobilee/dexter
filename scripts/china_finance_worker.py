#!/usr/bin/env python3
"""Bridge Dexter's TypeScript tools to web-gemini-hedge's AkShare helpers.

The worker reads one JSON object from stdin and writes one JSON object to stdout.
Any noisy output from imported helpers is redirected to stderr so the TypeScript
caller can parse stdout reliably.
"""

from __future__ import annotations

import contextlib
import dataclasses
import json
import math
import os
import re
import sys
import traceback
from pathlib import Path
from typing import Any


A_SHARE_RE = re.compile(r"^(?:SH|SZ|BJ)?\d{6}$|^\d{6}\.(?:SH|SZ|SS|BJ)$", re.I)
HK_RE = re.compile(r"^(?:HK)?\d{4,5}$|^\d{4,5}\.HK$", re.I)


def _json_default(value: Any) -> Any:
    try:
        import pandas as pd
        import numpy as np

        if isinstance(value, pd.DataFrame):
            return [_clean_record(row) for row in value.to_dict(orient="records")]
        if isinstance(value, pd.Series):
            return _clean_record(value.to_dict())
        if isinstance(value, pd.Timestamp):
            return value.strftime("%Y-%m-%d")
        if isinstance(value, np.integer):
            return int(value)
        if isinstance(value, np.floating):
            num = float(value)
            return None if not math.isfinite(num) else num
        if isinstance(value, np.ndarray):
            return value.tolist()
    except Exception:
        pass

    if dataclasses.is_dataclass(value):
        return dataclasses.asdict(value)
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _clean_value(value: Any) -> Any:
    if value is None:
        return None
    try:
        import pandas as pd

        if pd.isna(value):
            return None
    except Exception:
        pass
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if dataclasses.is_dataclass(value):
        return _clean_record(dataclasses.asdict(value))
    if isinstance(value, dict):
        return _clean_record(value)
    if isinstance(value, list):
        return [_clean_value(item) for item in value]
    return value


def _clean_record(record: dict[str, Any]) -> dict[str, Any]:
    return {str(key): _clean_value(value) for key, value in record.items()}


def _ok(data: Any, source: str, warnings: list[str] | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"ok": True, "data": _clean_value(data), "source": source}
    if warnings:
        payload["warnings"] = warnings
    return payload


def _err(error: str, detail: str | None = None) -> dict[str, Any]:
    payload = {"ok": False, "error": error}
    if detail:
        payload["detail"] = detail
    return payload


def _normalize_ticker(raw_ticker: str) -> dict[str, str]:
    raw = raw_ticker.strip().upper()

    if raw.endswith(".HK"):
        code = raw[:-3].zfill(5)
        return {"ticker": f"HK{code}", "code": code, "market": "HK", "currency": "HKD"}
    if raw.startswith("HK") and raw[2:].isdigit():
        code = raw[2:].zfill(5)
        return {"ticker": f"HK{code}", "code": code, "market": "HK", "currency": "HKD"}
    if HK_RE.match(raw) and raw.isdigit() and len(raw) in (4, 5) and raw.zfill(5).startswith("0"):
        code = raw.zfill(5)
        return {"ticker": f"HK{code}", "code": code, "market": "HK", "currency": "HKD"}

    if not A_SHARE_RE.match(raw):
        raise ValueError(
            f"Unsupported China/HK ticker '{raw_ticker}'. Use A-share formats like 600519.SH "
            "or HK formats like HK00700 / 00700 / 0700.HK."
        )

    code = re.sub(r"^(SH|SZ|BJ)", "", raw)
    code = re.sub(r"\.(SH|SZ|SS|BJ)$", "", code)
    explicit = None
    if raw.startswith("SH") or raw.endswith(".SH") or raw.endswith(".SS"):
        explicit = "SH"
    elif raw.startswith("SZ") or raw.endswith(".SZ"):
        explicit = "SZ"
    elif raw.startswith("BJ") or raw.endswith(".BJ"):
        explicit = "BJ"

    if explicit:
        market = explicit
    elif code.startswith(("600", "601", "603", "605", "688", "900")):
        market = "SH"
    elif code.startswith(("000", "001", "002", "003", "300", "301")) or code.startswith("3"):
        market = "SZ"
    elif code.startswith(("8", "9")):
        market = "BJ"
    else:
        market = "SH"

    return {"ticker": f"{market}{code}", "code": code, "market": market, "currency": "CNY"}


def _metric_to_record(metric: Any, normalized: dict[str, str]) -> dict[str, Any]:
    record = _clean_record(dataclasses.asdict(metric) if dataclasses.is_dataclass(metric) else dict(metric))
    revenue = _to_number(record.get("revenue"))
    net_profit = _to_number(record.get("net_profit"))
    total_assets = _to_number(record.get("total_assets"))
    total_equity = _to_number(record.get("total_equity"))
    total_liabilities = _to_number(record.get("total_liabilities"))
    operating_cash_flow = _to_number(record.get("operating_cash_flow"))

    derived = {
        "roe": _ratio(net_profit, total_equity),
        "debt_ratio": _ratio(total_liabilities, total_assets),
        "cash_flow_quality": _ratio(operating_cash_flow, net_profit),
    }
    return {
        "ticker": normalized["ticker"],
        "market": normalized["market"],
        "currency": normalized["currency"],
        **record,
        "derived_metrics": derived,
    }


def _to_number(value: Any) -> float | None:
    if value is None:
        return None
    try:
        num = float(value)
        return num if math.isfinite(num) else None
    except Exception:
        return None


def _ratio(numerator: float | None, denominator: float | None) -> float | None:
    if numerator is None or denominator in (None, 0):
        return None
    return numerator / denominator


def _first_number(row: dict[str, Any], keys: list[str]) -> Any:
    for key in keys:
        value = row.get(key)
        if _to_number(value) is not None:
            return value
    return None


def _cagr(latest: float | None, oldest: float | None, periods: int) -> float | None:
    if latest is None or oldest is None or oldest <= 0 or periods <= 0:
        return None
    try:
        return (latest / oldest) ** (1 / periods) - 1
    except Exception:
        return None


def _metrics_summary(records: list[dict[str, Any]]) -> dict[str, Any]:
    if len(records) < 2:
        return {}
    latest = records[0]
    oldest = records[-1]
    periods = len(records) - 1
    return {
        "revenue_cagr": _cagr(_to_number(latest.get("revenue")), _to_number(oldest.get("revenue")), periods),
        "net_profit_cagr": _cagr(_to_number(latest.get("net_profit")), _to_number(oldest.get("net_profit")), periods),
        "eps_cagr": _cagr(
            _to_number(latest.get("earnings_per_share")),
            _to_number(oldest.get("earnings_per_share")),
            periods,
        ),
    }


def _statement_record(row: dict[str, Any], normalized: dict[str, str]) -> dict[str, Any]:
    get = row.get
    # Statement rows should represent the reported period. web-gemini-hedge also
    # attaches TTM columns to the same row, so keep those separate to avoid
    # presenting TTM revenue as Q1/YTD revenue.
    total_revenue = _first_number(row, ["TOTAL_OPERATE_INCOME", "营业额"])
    operating_revenue = _first_number(row, ["OPERATE_INCOME"])
    revenue = total_revenue if total_revenue is not None else operating_revenue
    net_profit = _first_number(row, ["PARENT_NETPROFIT", "NETPROFIT", "股东应占溢利"])
    total_equity = _first_number(row, ["TOTAL_PARENT_EQUITY", "TOTAL_EQUITY", "总权益", "股东权益"])
    total_assets = _first_number(row, ["TOTAL_ASSETS", "总资产"])
    total_liabilities = _first_number(row, ["TOTAL_LIABILITIES", "总负债"])
    operating_cash_flow = _first_number(row, ["NETCASH_OPERATE", "经营业务现金净额"])
    netcash_invest = _first_number(row, ["NETCASH_INVEST", "投资业务现金净额"])
    free_cash_flow = None
    if free_cash_flow is None and operating_cash_flow is not None and netcash_invest is not None:
        op = _to_number(operating_cash_flow)
        inv = _to_number(netcash_invest)
        free_cash_flow = None if op is None or inv is None else op + inv

    revenue_ttm = _first_number(row, ["TOTAL_OPERATE_INCOME_TTM", "OPERATE_INCOME_TTM", "营业额TTM"])
    net_profit_ttm = _first_number(row, ["PARENT_NETPROFIT_TTM", "NETPROFIT_TTM", "股东应占溢利TTM"])
    operating_cash_flow_ttm = _first_number(row, ["NETCASH_OPERATE_TTM", "经营业务现金净额TTM"])
    netcash_invest_ttm = _first_number(row, ["NETCASH_INVEST_TTM", "投资业务现金净额TTM"])
    free_cash_flow_ttm = _first_number(row, ["FREE_CASH_FLOW_TTM"])
    if free_cash_flow_ttm is None and operating_cash_flow_ttm is not None and netcash_invest_ttm is not None:
        op_ttm = _to_number(operating_cash_flow_ttm)
        inv_ttm = _to_number(netcash_invest_ttm)
        free_cash_flow_ttm = None if op_ttm is None or inv_ttm is None else op_ttm + inv_ttm

    report_period = get("REPORT_DATE") or get("报告期")
    currency = "REPORTED" if normalized["market"] == "HK" else normalized["currency"]
    return {
        "ticker": normalized["ticker"],
        "market": normalized["market"],
        "report_period": str(report_period)[:10] if report_period is not None else None,
        "currency": currency,
        "income_statement": {
            "revenue": revenue,
            "total_revenue": total_revenue,
            "operating_revenue": operating_revenue,
            "operating_cost": _first_number(row, ["OPERATE_COST"]),
            "selling_expense": _first_number(row, ["SALE_EXPENSE"]),
            "management_expense": _first_number(row, ["MANAGE_EXPENSE"]),
            "finance_expense": _first_number(row, ["FINANCE_EXPENSE"]),
            "research_expense": _first_number(row, ["RESEARCH_EXPENSE"]),
            "operating_profit": _first_number(row, ["OPERATE_PROFIT"]),
            "net_profit": net_profit,
            "deducted_net_profit": _first_number(row, ["DEDUCT_PARENT_NETPROFIT"]),
            "eps": _first_number(row, ["BASIC_EPS", "每股基本盈利"]),
        },
        "balance_sheet": {
            "total_assets": total_assets,
            "current_assets": get("TOTAL_CURRENT_ASSETS"),
            "noncurrent_assets": get("TOTAL_NONCURRENT_ASSETS"),
            "cash": get("MONETARYFUNDS"),
            "accounts_receivable": get("ACCOUNTS_RECE"),
            "inventory": get("INVENTORY"),
            "fixed_assets": get("FIXED_ASSET"),
            "total_liabilities": total_liabilities,
            "current_liabilities": get("TOTAL_CURRENT_LIAB"),
            "noncurrent_liabilities": get("TOTAL_NONCURRENT_LIAB"),
            "equity": total_equity,
            "share_capital": get("SHARE_CAPITAL") or get("股本"),
        },
        "cash_flow_statement": {
            "operating_cash_flow": operating_cash_flow,
            "investing_cash_flow": netcash_invest,
            "financing_cash_flow": _first_number(row, ["NETCASH_FINANCE", "融资业务现金净额"]),
            "ending_cash": _first_number(row, ["END_CCE"]),
            "free_cash_flow": free_cash_flow,
        },
        "derived_metrics": {
            "roe": _ratio(_to_number(net_profit), _to_number(total_equity)),
            "debt_ratio": _ratio(_to_number(total_liabilities), _to_number(total_assets)),
            "cash_flow_quality": _ratio(_to_number(operating_cash_flow), _to_number(net_profit)),
        },
        "ttm_metrics": {
            "revenue": revenue_ttm,
            "net_profit": net_profit_ttm,
            "operating_cash_flow": operating_cash_flow_ttm,
            "free_cash_flow": free_cash_flow_ttm,
            "roe": _ratio(_to_number(net_profit_ttm), _to_number(total_equity)),
            "cash_flow_quality": _ratio(_to_number(operating_cash_flow_ttm), _to_number(net_profit_ttm)),
        },
    }


def _action_profile(args: dict[str, Any], normalized: dict[str, str], simple: Any, stock_history: Any) -> dict[str, Any]:
    if normalized["market"] == "HK":
        profile = simple.get_hk_company_basic_info(normalized["ticker"])
    else:
        profile = simple.get_company_profile(normalized["ticker"])
    return _ok({"ticker": normalized["ticker"], "market": normalized["market"], "profile": profile}, "web-gemini-hedge/simple_stock_tools")


def _action_statements(args: dict[str, Any], normalized: dict[str, str], simple: Any, stock_history: Any) -> dict[str, Any]:
    limit = int(args.get("limit") or 20)
    reference_date = args.get("reference_date")
    if normalized["market"] == "HK":
        df = simple.get_hk_financial_indicator(normalized["ticker"], limit=limit)
    else:
        df = simple.get_hs_financial_indicator_from_reports(normalized["ticker"], limit=limit)
    rows_raw = _json_default(df)
    rows = rows_raw if isinstance(rows_raw, list) else []
    if reference_date:
        rows = [row for row in rows if str(row.get("REPORT_DATE") or row.get("报告期") or "")[:10] <= reference_date]
    records = [_statement_record(row, normalized) for row in rows[:limit]]
    return _ok(records, "web-gemini-hedge/financial_statements")


def _action_metrics(args: dict[str, Any], normalized: dict[str, str], simple: Any, stock_history: Any) -> dict[str, Any]:
    limit = int(args.get("limit") or 20)
    source_limit = max(limit + 4, 20)
    reference_date = args.get("reference_date")
    if normalized["market"] == "HK":
        try:
            metrics = simple.get_hk_metric_list(
                normalized["ticker"],
                limit=source_limit,
                reference_date=reference_date,
            )
        except TypeError:
            metrics = simple.get_hk_metric_list(normalized["ticker"], limit=source_limit)
    else:
        try:
            metrics = simple.get_hs_metric_list_yearly_ttm(
                normalized["ticker"],
                limit=source_limit,
                reference_date=reference_date,
            )
        except TypeError:
            metrics = simple.get_hs_metric_list_yearly_ttm(normalized["ticker"], limit=source_limit)
    metrics = metrics or []
    records = [_metric_to_record(metric, normalized) for metric in metrics[:limit]]
    return _ok({"records": records, "summary": _metrics_summary(records)}, "web-gemini-hedge/financial_metrics")


def _action_dividends(args: dict[str, Any], normalized: dict[str, str], simple: Any, stock_history: Any) -> dict[str, Any]:
    if normalized["market"] == "HK":
        raw = simple.get_hk_dividend_info(normalized["ticker"])
    else:
        raw = simple.get_hs_dividend_history(normalized["ticker"])
    parsed = None
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = None
    return _ok({"ticker": normalized["ticker"], "market": normalized["market"], "raw": raw, "parsed": parsed}, "web-gemini-hedge/dividends")


def _action_valuation_history(args: dict[str, Any], normalized: dict[str, str], simple: Any, stock_history: Any) -> dict[str, Any]:
    period = args.get("period") or "1y"
    warnings: list[str] = []
    if normalized["market"] == "HK":
        data = stock_history.get_stock_historical_pe_and_market_cap(normalized["ticker"], period=period)
        warnings.append("HK valuation history includes PE, market cap and price where available; PB/PS/PCF may be unavailable from the source.")
    else:
        data = stock_history.get_stock_valuation_history(normalized["ticker"], period=period)
    return _ok(data, "web-gemini-hedge/valuation_history", warnings=warnings)


ACTIONS = {
    "company_profile": _action_profile,
    "financial_statements": _action_statements,
    "financial_metrics": _action_metrics,
    "dividends": _action_dividends,
    "valuation_history": _action_valuation_history,
}


def main() -> int:
    try:
        raw_request = sys.argv[1] if len(sys.argv) > 1 else sys.stdin.read()
        request = json.loads(raw_request or "{}")
        action = request.get("action")
        if action not in ACTIONS:
            print(json.dumps(_err(f"Unknown action '{action}'"), ensure_ascii=False))
            return 0

        root = Path(os.environ.get("WEB_GEMINI_HEDGE_PATH") or "~/projects/personal/web-gemini-hedge").expanduser()
        if not root.exists():
            print(json.dumps(_err("web-gemini-hedge path not found", str(root)), ensure_ascii=False))
            return 0

        sys.path.insert(0, str(root))
        ticker = request.get("ticker")
        if not isinstance(ticker, str) or not ticker.strip():
            print(json.dumps(_err("Missing ticker"), ensure_ascii=False))
            return 0
        normalized = _normalize_ticker(ticker)

        with contextlib.redirect_stdout(sys.stderr):
            from tools import simple_stock_tools
            from tools import stock_history_tools
            result = ACTIONS[action](request, normalized, simple_stock_tools, stock_history_tools)

        print(json.dumps(result, ensure_ascii=False, default=_json_default))
        return 0
    except Exception as exc:
        print(json.dumps(_err(str(exc), traceback.format_exc()), ensure_ascii=False))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
