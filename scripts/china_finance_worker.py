#!/usr/bin/env python3
"""AkShare-backed worker for Dexter's A/H share finance tools.

The worker accepts a JSON object via argv[1] or stdin and writes a single JSON
object to stdout. AkShare can print progress/noise while fetching data, so main
execution redirects stdout to stderr until the final JSON payload is emitted.
"""

from __future__ import annotations

import contextlib
import dataclasses
import json
import math
import re
import sys
import traceback
from datetime import date
from typing import Any, Callable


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


def _to_number(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped or stripped.lower() in {"false", "nan", "none", "null", "--", "—"}:
            return None
        multiplier = 1
        if stripped.endswith("万亿"):
            multiplier = 1_000_000_000_000
            stripped = stripped[:-2]
        elif stripped.endswith("亿"):
            multiplier = 100_000_000
            stripped = stripped[:-1]
        elif stripped.endswith("万"):
            multiplier = 10_000
            stripped = stripped[:-1]
        stripped = stripped.replace(",", "").replace("%", "")
        try:
            num = float(stripped) * multiplier
            return num if math.isfinite(num) else None
        except Exception:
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


def _first_value(row: dict[str, Any], keys: list[str]) -> Any:
    for key in keys:
        value = row.get(key)
        if value not in (None, ""):
            return value
    return None


def _date_key(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value)[:10]
    return text if re.match(r"^\d{4}-\d{2}-\d{2}$", text) else None


def _date_tuple(value: str) -> tuple[int, int, int]:
    year, month, day = value.split("-")
    return int(year), int(month), int(day)


def _period_sort_key(row: dict[str, Any]) -> tuple[int, int, int]:
    period = str(row.get("REPORT_DATE") or row.get("报告期") or row.get("report_period") or "0000-00-00")[:10]
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", period):
        return (0, 0, 0)
    return _date_tuple(period)


def _records_from_df(df: Any) -> list[dict[str, Any]]:
    if isinstance(df, list):
        return [_clean_record(row) for row in df if isinstance(row, dict)]
    rows = _json_default(df)
    return rows if isinstance(rows, list) else []


def _fetch_dataframe(fn: Callable[[], Any], warnings: list[str], label: str) -> Any:
    try:
        return fn()
    except Exception as exc:
        warnings.append(f"{label} failed: {exc}")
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


def _metric_to_record(statement: dict[str, Any]) -> dict[str, Any]:
    income = statement.get("income_statement") or {}
    balance = statement.get("balance_sheet") or {}
    cash = statement.get("cash_flow_statement") or {}
    ttm = statement.get("ttm_metrics") or {}
    revenue = _to_number(ttm.get("revenue")) or _to_number(income.get("revenue"))
    net_profit = _to_number(ttm.get("net_profit")) or _to_number(income.get("net_profit"))
    operating_cash_flow = _to_number(ttm.get("operating_cash_flow")) or _to_number(cash.get("operating_cash_flow"))
    free_cash_flow = _to_number(ttm.get("free_cash_flow")) or _to_number(cash.get("free_cash_flow"))
    total_assets = _to_number(balance.get("total_assets"))
    total_equity = _to_number(balance.get("equity"))
    total_liabilities = _to_number(balance.get("total_liabilities"))
    return {
        "ticker": statement.get("ticker"),
        "market": statement.get("market"),
        "currency": statement.get("currency"),
        "revenue": revenue,
        "net_profit": net_profit,
        "earnings_per_share": _to_number(ttm.get("eps")) or _to_number(income.get("eps")),
        "total_assets": total_assets,
        "total_equity": total_equity,
        "operating_cash_flow": operating_cash_flow,
        "free_cash_flow": free_cash_flow,
        "total_liabilities": total_liabilities,
        "report_date": statement.get("report_period"),
        "netcash_finance": _to_number(ttm.get("financing_cash_flow")) or _to_number(cash.get("financing_cash_flow")),
        "netcash_invest": _to_number(ttm.get("investing_cash_flow")) or _to_number(cash.get("investing_cash_flow")),
        "share_capital": balance.get("share_capital"),
        "derived_metrics": {
            "roe": _ratio(net_profit, total_equity),
            "debt_ratio": _ratio(total_liabilities, total_assets),
            "cash_flow_quality": _ratio(operating_cash_flow, net_profit),
        },
    }


def _is_flow_key(key: str) -> bool:
    return key in {
        "TOTAL_OPERATE_INCOME",
        "OPERATE_INCOME",
        "PARENT_NETPROFIT",
        "NETPROFIT",
        "DEDUCT_PARENT_NETPROFIT",
        "BASIC_EPS",
        "NETCASH_OPERATE",
        "NETCASH_INVEST",
        "NETCASH_FINANCE",
        "营业额",
        "营运收入",
        "股东应占溢利",
        "每股基本盈利",
        "经营业务现金净额",
        "投资业务现金净额",
        "融资业务现金净额",
    }


def _add_ttm_fields(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_period = {str(row.get("REPORT_DATE") or row.get("报告期"))[:10]: row for row in rows}
    for row in rows:
        period = str(row.get("REPORT_DATE") or row.get("报告期") or "")[:10]
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", period):
            continue
        year, month, day = _date_tuple(period)
        prev_annual = by_period.get(f"{year - 1}-12-31")
        prev_same = by_period.get(f"{year - 1}-{month:02d}-{day:02d}")
        for key, value in list(row.items()):
            if not _is_flow_key(key):
                continue
            current = _to_number(value)
            if current is None:
                continue
            ttm_key = f"{key}_TTM" if re.match(r"^[A-Z_]+$", key) else f"{key}TTM"
            if month == 12 and day == 31:
                row[ttm_key] = current
                continue
            prev_annual_value = _to_number(prev_annual.get(key)) if prev_annual else None
            prev_same_value = _to_number(prev_same.get(key)) if prev_same else None
            if prev_annual_value is not None and prev_same_value is not None:
                row[ttm_key] = current + prev_annual_value - prev_same_value
    return rows


def _statement_record(row: dict[str, Any], normalized: dict[str, str]) -> dict[str, Any]:
    total_revenue = _first_number(row, ["TOTAL_OPERATE_INCOME", "营业额"])
    operating_revenue = _first_number(row, ["OPERATE_INCOME", "营运收入"])
    revenue = total_revenue if total_revenue is not None else operating_revenue
    net_profit = _first_number(row, ["PARENT_NETPROFIT", "NETPROFIT", "股东应占溢利"])
    total_assets = _first_number(row, ["TOTAL_ASSETS", "总资产"])
    total_liabilities = _first_number(row, ["TOTAL_LIABILITIES", "总负债"])
    total_equity = _first_number(row, ["TOTAL_PARENT_EQUITY", "TOTAL_EQUITY", "净资产", "总权益", "股东权益"])
    if total_equity is None:
        assets = _to_number(total_assets)
        liabilities = _to_number(total_liabilities)
        if assets is not None and liabilities is not None:
            total_equity = assets - liabilities

    operating_cash_flow = _first_number(row, ["NETCASH_OPERATE", "经营业务现金净额"])
    netcash_invest = _first_number(row, ["NETCASH_INVEST", "投资业务现金净额"])
    free_cash_flow = None
    if operating_cash_flow is not None and netcash_invest is not None:
        op = _to_number(operating_cash_flow)
        inv = _to_number(netcash_invest)
        free_cash_flow = None if op is None or inv is None else op + inv

    revenue_ttm = _first_number(row, ["TOTAL_OPERATE_INCOME_TTM", "OPERATE_INCOME_TTM", "营业额TTM", "营运收入TTM"])
    net_profit_ttm = _first_number(row, ["PARENT_NETPROFIT_TTM", "NETPROFIT_TTM", "股东应占溢利TTM"])
    operating_cash_flow_ttm = _first_number(row, ["NETCASH_OPERATE_TTM", "经营业务现金净额TTM"])
    netcash_invest_ttm = _first_number(row, ["NETCASH_INVEST_TTM", "投资业务现金净额TTM"])
    financing_cash_flow_ttm = _first_number(row, ["NETCASH_FINANCE_TTM", "融资业务现金净额TTM"])
    eps_ttm = _first_number(row, ["BASIC_EPS_TTM", "每股基本盈利TTM"])
    free_cash_flow_ttm = _first_number(row, ["FREE_CASH_FLOW_TTM"])
    if free_cash_flow_ttm is None and operating_cash_flow_ttm is not None and netcash_invest_ttm is not None:
        op_ttm = _to_number(operating_cash_flow_ttm)
        inv_ttm = _to_number(netcash_invest_ttm)
        free_cash_flow_ttm = None if op_ttm is None or inv_ttm is None else op_ttm + inv_ttm

    report_period = _date_key(row.get("REPORT_DATE") or row.get("报告期"))
    currency = _first_value(row, ["CURRENCY", "币种"]) or ("REPORTED" if normalized["market"] == "HK" else normalized["currency"])
    return {
        "ticker": normalized["ticker"],
        "market": normalized["market"],
        "report_period": report_period,
        "currency": currency,
        "income_statement": {
            "revenue": revenue,
            "total_revenue": total_revenue,
            "operating_revenue": operating_revenue,
            "operating_cost": _first_number(row, ["OPERATE_COST", "营运支出"]),
            "selling_expense": _first_number(row, ["SALE_EXPENSE", "销售及分销费用"]),
            "management_expense": _first_number(row, ["MANAGE_EXPENSE", "行政开支"]),
            "finance_expense": _first_number(row, ["FINANCE_EXPENSE", "融资成本"]),
            "research_expense": _first_number(row, ["RESEARCH_EXPENSE"]),
            "operating_profit": _first_number(row, ["OPERATE_PROFIT", "经营溢利"]),
            "net_profit": net_profit,
            "deducted_net_profit": _first_number(row, ["DEDUCT_PARENT_NETPROFIT"]),
            "eps": _first_number(row, ["BASIC_EPS", "每股基本盈利"]),
        },
        "balance_sheet": {
            "total_assets": total_assets,
            "current_assets": _first_number(row, ["TOTAL_CURRENT_ASSETS", "流动资产合计"]),
            "noncurrent_assets": _first_number(row, ["TOTAL_NONCURRENT_ASSETS", "非流动资产合计"]),
            "cash": _first_number(row, ["MONETARYFUNDS", "现金及等价物"]),
            "accounts_receivable": _first_number(row, ["ACCOUNTS_RECE", "应收帐款"]),
            "inventory": _first_number(row, ["INVENTORY", "存货"]),
            "fixed_assets": _first_number(row, ["FIXED_ASSET", "物业厂房及设备"]),
            "total_liabilities": total_liabilities,
            "current_liabilities": _first_number(row, ["TOTAL_CURRENT_LIAB", "流动负债合计"]),
            "noncurrent_liabilities": _first_number(row, ["TOTAL_NONCURRENT_LIAB", "非流动负债合计"]),
            "equity": total_equity,
            "share_capital": _first_number(row, ["SHARE_CAPITAL", "股本", "已发行股本"]),
        },
        "cash_flow_statement": {
            "operating_cash_flow": operating_cash_flow,
            "investing_cash_flow": netcash_invest,
            "financing_cash_flow": _first_number(row, ["NETCASH_FINANCE", "融资业务现金净额"]),
            "ending_cash": _first_number(row, ["END_CCE", "END_CASH", "期末现金"]),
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
            "investing_cash_flow": netcash_invest_ttm,
            "financing_cash_flow": financing_cash_flow_ttm,
            "free_cash_flow": free_cash_flow_ttm,
            "eps": eps_ttm,
            "roe": _ratio(_to_number(net_profit_ttm), _to_number(total_equity)),
            "cash_flow_quality": _ratio(_to_number(operating_cash_flow_ttm), _to_number(net_profit_ttm)),
        },
    }


def _merge_rows_by_period(*row_groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_period: dict[str, dict[str, Any]] = {}
    for rows in row_groups:
        for row in rows:
            period = _date_key(row.get("REPORT_DATE") or row.get("报告期"))
            if not period:
                continue
            merged = by_period.setdefault(period, {"REPORT_DATE": period})
            merged.update(row)
            merged["REPORT_DATE"] = period
    return sorted(by_period.values(), key=_period_sort_key, reverse=True)


def _pivot_hk_long_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_period: dict[str, dict[str, Any]] = {}
    for row in rows:
        period = _date_key(row.get("REPORT_DATE") or row.get("报告期"))
        item = row.get("STD_ITEM_NAME")
        if not period or not item:
            continue
        target = by_period.setdefault(period, {"REPORT_DATE": period})
        target[str(item)] = row.get("AMOUNT")
    return sorted(by_period.values(), key=_period_sort_key, reverse=True)


def _limit_rows(rows: list[dict[str, Any]], limit: int, reference_date: str | None) -> list[dict[str, Any]]:
    filtered = rows
    if reference_date:
        filtered = [
            row for row in rows
            if str(row.get("REPORT_DATE") or row.get("报告期") or row.get("report_period") or "")[:10] <= reference_date
        ]
    return filtered[:limit]


def _fetch_a_share_statement_rows(ak: Any, normalized: dict[str, str], limit: int, warnings: list[str]) -> list[dict[str, Any]]:
    symbol = normalized["ticker"]
    profit = _records_from_df(_fetch_dataframe(lambda: ak.stock_profit_sheet_by_report_em(symbol=symbol), warnings, "stock_profit_sheet_by_report_em"))
    balance = _records_from_df(_fetch_dataframe(lambda: ak.stock_balance_sheet_by_report_em(symbol=symbol), warnings, "stock_balance_sheet_by_report_em"))
    cash = _records_from_df(_fetch_dataframe(lambda: ak.stock_cash_flow_sheet_by_report_em(symbol=symbol), warnings, "stock_cash_flow_sheet_by_report_em"))
    rows = _merge_rows_by_period(profit, balance, cash)
    return _add_ttm_fields(rows)[: max(limit, 20)]


def _fetch_hk_statement_rows(ak: Any, normalized: dict[str, str], limit: int, warnings: list[str]) -> list[dict[str, Any]]:
    code = normalized["code"]
    profit = _pivot_hk_long_rows(_records_from_df(_fetch_dataframe(
        lambda: ak.stock_financial_hk_report_em(stock=code, symbol="利润表", indicator="报告期"),
        warnings,
        "stock_financial_hk_report_em/利润表",
    )))
    balance = _pivot_hk_long_rows(_records_from_df(_fetch_dataframe(
        lambda: ak.stock_financial_hk_report_em(stock=code, symbol="资产负债表", indicator="报告期"),
        warnings,
        "stock_financial_hk_report_em/资产负债表",
    )))
    cash = _pivot_hk_long_rows(_records_from_df(_fetch_dataframe(
        lambda: ak.stock_financial_hk_report_em(stock=code, symbol="现金流量表", indicator="报告期"),
        warnings,
        "stock_financial_hk_report_em/现金流量表",
    )))
    rows = _merge_rows_by_period(profit, balance, cash)
    return _add_ttm_fields(rows)[: max(limit, 20)]


def _format_profile_text(profile: Any) -> str:
    if isinstance(profile, list):
        if len(profile) == 1 and isinstance(profile[0], dict):
            return "\n".join(f"{key}: {value}" for key, value in profile[0].items() if value not in (None, ""))
        lines = []
        for row in profile[:60]:
            if isinstance(row, dict):
                if "item" in row and "value" in row:
                    lines.append(f"{row['item']}: {row['value']}")
                else:
                    lines.append(", ".join(f"{key}: {value}" for key, value in row.items() if value not in (None, "")))
        return "\n".join(lines)
    if isinstance(profile, dict):
        return "\n".join(f"{key}: {value}" for key, value in profile.items() if value not in (None, ""))
    return str(profile or "No profile available.")


def _action_profile(args: dict[str, Any], normalized: dict[str, str], ak: Any) -> dict[str, Any]:
    warnings: list[str] = []
    if normalized["market"] == "HK":
        profile_df = _fetch_dataframe(lambda: ak.stock_hk_company_profile_em(symbol=normalized["code"]), warnings, "stock_hk_company_profile_em")
        security_df = _fetch_dataframe(lambda: ak.stock_hk_security_profile_em(symbol=normalized["code"]), warnings, "stock_hk_security_profile_em")
        profile = {"company_profile": _records_from_df(profile_df), "security_profile": _records_from_df(security_df)}
    else:
        profile_df = _fetch_dataframe(lambda: ak.stock_individual_info_em(symbol=normalized["code"]), warnings, "stock_individual_info_em")
        profile = _records_from_df(profile_df)
    return _ok(
        {
            "ticker": normalized["ticker"],
            "market": normalized["market"],
            "profile": _format_profile_text(profile),
            "raw_profile": profile,
        },
        "akshare/company_profile",
        warnings=warnings,
    )


def _action_statements(args: dict[str, Any], normalized: dict[str, str], ak: Any) -> dict[str, Any]:
    limit = int(args.get("limit") or 20)
    reference_date = args.get("reference_date")
    warnings: list[str] = []
    source_limit = max(limit + 4, 20)
    rows = (
        _fetch_hk_statement_rows(ak, normalized, source_limit, warnings)
        if normalized["market"] == "HK"
        else _fetch_a_share_statement_rows(ak, normalized, source_limit, warnings)
    )
    records = [_statement_record(row, normalized) for row in _limit_rows(rows, limit, reference_date)]
    return _ok(records, "akshare/financial_statements", warnings=warnings)


def _action_metrics(args: dict[str, Any], normalized: dict[str, str], ak: Any) -> dict[str, Any]:
    limit = int(args.get("limit") or 20)
    reference_date = args.get("reference_date")
    warnings: list[str] = []
    source_limit = max(limit + 8, 24)
    rows = (
        _fetch_hk_statement_rows(ak, normalized, source_limit, warnings)
        if normalized["market"] == "HK"
        else _fetch_a_share_statement_rows(ak, normalized, source_limit, warnings)
    )
    statements = [_statement_record(row, normalized) for row in _limit_rows(rows, source_limit, reference_date)]
    if statements:
        latest_period = str(statements[0].get("report_period") or "")
        month_day = latest_period[5:10] if len(latest_period) >= 10 else ""
        same_cadence = [row for row in statements if str(row.get("report_period") or "")[5:10] == month_day]
        if same_cadence:
            statements = same_cadence
    records = [_metric_to_record(statement) for statement in statements[:limit]]

    if normalized["market"] == "HK":
        indicator = _records_from_df(_fetch_dataframe(
            lambda: ak.stock_hk_financial_indicator_em(symbol=normalized["code"]),
            warnings,
            "stock_hk_financial_indicator_em",
        ))
        if indicator and records:
            records[0]["current_market_indicators"] = indicator[0]
    else:
        abstract = _records_from_df(_fetch_dataframe(
            lambda: ak.stock_financial_abstract_ths(symbol=normalized["code"]),
            warnings,
            "stock_financial_abstract_ths",
        ))
        by_period = {str(row.get("报告期"))[:10]: row for row in abstract}
        for record in records:
            period = str(record.get("report_date") or "")[:10]
            if period in by_period:
                record["source_abstract"] = by_period[period]

    return _ok({"records": records, "summary": _metrics_summary(records)}, "akshare/financial_metrics", warnings=warnings)


def _dataframe_payload(df: Any) -> dict[str, Any]:
    rows = _records_from_df(df)
    columns = list(df.columns) if hasattr(df, "columns") else (list(rows[0].keys()) if rows else [])
    return {"columns": columns, "data": [[row.get(column) for column in columns] for row in rows]}


def _action_dividends(args: dict[str, Any], normalized: dict[str, str], ak: Any) -> dict[str, Any]:
    warnings: list[str] = []
    if normalized["market"] == "HK":
        df = _fetch_dataframe(lambda: ak.stock_hk_dividend_payout_em(symbol=normalized["code"]), warnings, "stock_hk_dividend_payout_em")
        source = "akshare/stock_hk_dividend_payout_em"
    else:
        df = _fetch_dataframe(lambda: ak.stock_dividend_cninfo(symbol=normalized["code"]), warnings, "stock_dividend_cninfo")
        source = "akshare/stock_dividend_cninfo"
    rows = _records_from_df(df)
    return _ok({"ticker": normalized["ticker"], "market": normalized["market"], "raw": rows, "parsed": _dataframe_payload(df)}, source, warnings=warnings)


def _period_to_akshare(period: str) -> str:
    return {
        "1m": "近一月",
        "3m": "近三月",
        "6m": "近六月",
        "1y": "近一年",
        "3y": "近三年",
        "5y": "近五年",
        "all": "全部",
    }.get(period, "近一年")


def _merge_valuation_series(series: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    merged: dict[str, dict[str, Any]] = {}
    for field, rows in series.items():
        for row in rows:
            date_value = _date_key(row.get("date") or row.get("日期"))
            if not date_value:
                continue
            target = merged.setdefault(date_value, {"date": date_value})
            target[field] = _to_number(row.get("value") or row.get("值"))
    dates = sorted(merged.keys())
    return {
        "dates": dates,
        "market_cap": [merged[day].get("market_cap") for day in dates],
        "pe_ttm": [merged[day].get("pe_ttm") for day in dates],
        "pb": [merged[day].get("pb") for day in dates],
        "ps_ttm": [merged[day].get("ps_ttm") for day in dates],
    }


def _action_valuation_history(args: dict[str, Any], normalized: dict[str, str], ak: Any) -> dict[str, Any]:
    period = _period_to_akshare(str(args.get("period") or "1y"))
    warnings: list[str] = []
    if normalized["market"] == "HK":
        snapshot = _records_from_df(_fetch_dataframe(
            lambda: ak.stock_hk_valuation_comparison_em(symbol=normalized["code"]),
            warnings,
            "stock_hk_valuation_comparison_em",
        ))
        warnings.append("AkShare HK historical valuation series is unavailable for this ticker; returning current valuation snapshot.")
        return _ok(
            {"ticker": normalized["ticker"], "market": "HK", "snapshot_date": date.today().isoformat(), "snapshot": snapshot[0] if snapshot else None},
            "akshare/stock_hk_valuation_comparison_em",
            warnings=warnings,
        )

    indicators = {
        "market_cap": "总市值",
        "pe_ttm": "市盈率(TTM)",
        "pb": "市净率",
        "ps_ttm": "市销率(TTM)",
    }
    series: dict[str, list[dict[str, Any]]] = {}
    for field, indicator in indicators.items():
        df = _fetch_dataframe(
            lambda indicator=indicator: ak.stock_zh_valuation_baidu(symbol=normalized["code"], indicator=indicator, period=period),
            warnings,
            f"stock_zh_valuation_baidu/{indicator}",
        )
        rows = _records_from_df(df)
        if rows:
            series[field] = rows
    return _ok(_merge_valuation_series(series), "akshare/stock_zh_valuation_baidu", warnings=warnings)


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

        ticker = request.get("ticker")
        if not isinstance(ticker, str) or not ticker.strip():
            print(json.dumps(_err("Missing ticker"), ensure_ascii=False))
            return 0
        normalized = _normalize_ticker(ticker)

        with contextlib.redirect_stdout(sys.stderr):
            import akshare as ak

            result = ACTIONS[action](request, normalized, ak)

        print(json.dumps(result, ensure_ascii=False, default=_json_default))
        return 0
    except Exception as exc:
        print(json.dumps(_err(str(exc), traceback.format_exc()), ensure_ascii=False))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
