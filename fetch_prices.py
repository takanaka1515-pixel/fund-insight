#!/usr/bin/env python3
"""Safely refresh public mutual-fund NAVs and ETF closing prices for fund-insight.

No brokerage login, private holding data, or account IDs are used. Public
sources are verified; failed fetches preserve the previously saved quotes.
"""
from __future__ import annotations

import csv
import datetime as dt
from html.parser import HTMLParser
import json
import pathlib
import re
import sys
import unicodedata
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent if HERE.name == "scripts" else HERE
OUT = ROOT / "prices.json"

FUNDS = {
    "sp500": {
        "fund_cd": "253266", "association_cd": "03311187",
        "required_name": ("emaxis", "slim", "米国株式", "s&p500"),
        "name": "eMAXIS Slim 米国株式（S&P500）",
    },
    "allcountry": {
        "fund_cd": "253425", "association_cd": "0331418A",
        "required_name": ("emaxis", "slim", "全世界株式", "オール", "カントリー"),
        "name": "eMAXIS Slim 全世界株式（オール・カントリー）",
    },
    "invesco": {
        "association_cd": "18312991", "isin": "JP90C0002EX1",
        "required_name": ("インベスコ", "世界厳選株式オープン", "為替ヘッジなし", "毎月決算型"),
        "name": "インベスコ 世界厳選株式オープン（為替ヘッジなし・毎月決算型）",
    },
    "wcm": {
        "association_cd": "6831221A",
        "required_name": ("WCM", "世界成長株厳選ファンド", "予想分配金提示型"),
        "name": "WCM 世界成長株厳選ファンド（予想分配金提示型）",
    },
    "the5g": {
        "association_cd": "64311215", "isin": "JP90C000LG75",
        "required_name": ("次世代通信関連", "世界株式戦略ファンド", "予想分配金提示型"),
        "name": "次世代通信関連 世界株式戦略ファンド（予想分配金提示型）",
    },
    "563a": {
        "unit": "perunit",
        "required_name": ("グローバルX", "NASDAQ100", "デイリー", "カバード", "コール", "ETF"),
        "name": "グローバルX NASDAQ100・デイリー・カバード・コール ETF",
    },
}

OFFICIAL = "https://developer.am.mufg.jp/fund_information_latest/fund_cd/{}"
CHART = "https://www.am.mufg.jp/fund_file/chart/chart_data_{}.js"
FALLBACK = "https://site0.sbisec.co.jp/marble/fund/history/standardprice.do?fund_sec_code={}"
RAKUTEN = "https://www.rakuten-sec.co.jp/web/fund/detail/?ID={}"
WCM_CSV = "https://www.alamco.co.jp/fund/csv/171514_price.csv"
ETF_SBI = (
    "https://www.sbisec.co.jp/ETGate/WPLETsiR001Control/WPLETsiR001Ilst10/"
    "getDetailOfStockPriceJP?OutSide=on&exchange_code=JPN&getFlg=on&stock_sec_code_mul=563A"
)
HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; fund-insight-personal/0.14)",
    "Accept": "application/json,text/html;q=0.9,*/*;q=0.8",
    "Accept-Language": "ja,en;q=0.7",
}


def clean_name(value: str) -> str:
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", str(value))).lower()


def check_name(fid: str, value: str) -> None:
    name = clean_name(value)
    if not all(clean_name(term) in name for term in FUNDS[fid]["required_name"]):
        raise ValueError("ファンド名を検証できません: " + repr(value[:140]))


def check_day(day: str) -> dt.date:
    raw = str(day).replace("/", "").replace("-", "")
    if not re.fullmatch(r"20\d{6}", raw):
        raise ValueError("不正な基準日: " + repr(day))
    result = dt.datetime.strptime(raw, "%Y%m%d").date()
    today = dt.datetime.now(dt.timezone(dt.timedelta(hours=9))).date()
    if not dt.date(2020, 1, 1) <= result <= today:
        raise ValueError("基準日が範囲外")
    if (today - result).days > 14:
        raise ValueError("基準日が古い: " + result.isoformat())
    return result


def make_quote(fid: str, date: str, nav: int, source: str, url: str) -> dict:
    day = check_day(date)
    unit = FUNDS[fid].get("unit", "per10000")
    minimum, maximum = (50, 100_000) if unit == "perunit" else (1000, 500_000)
    if not minimum <= nav <= maximum:
        raise ValueError("価格が異常値: " + repr(nav))
    return {
        "fundId": fid, "date": day.isoformat(), "price": nav,
        "unit": unit, "source": source, "sourceUrl": url,
        "name": FUNDS[fid]["name"],
    }


def fetch_text(url: str) -> str:
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=20) as resp:
        if resp.status != 200:
            raise ValueError("HTTP " + str(resp.status))
        raw = resp.read(2_000_001)
        if len(raw) > 2_000_000:
            raise ValueError("レスポンスが大きすぎます")
        charset = resp.headers.get_content_charset()
    for enc in ("utf-8-sig", "cp932", charset):
        if not enc or enc.lower() in ("iso-8859-1", "latin-1"):
            continue
        try:
            decoded = raw.decode(enc)
            if "datasets" in decoded or '"ROWS"' in decoded or "基準価額" in decoded or ("現在値" in decoded and "前日終値" in decoded):
                return decoded
        except (UnicodeError, LookupError):
            pass
    raise ValueError("公開価格データを正しく読み取れません")


def from_official(fid: str) -> dict:
    cfg = FUNDS[fid]
    url = OFFICIAL.format(cfg["fund_cd"])
    response = json.loads(fetch_text(url))
    if not isinstance(response, dict) or not isinstance(response.get("datasets"), list):
        raise ValueError("公式APIの形式が不正")
    items = response["datasets"]
    if len(items) != 1 or not isinstance(items[0], dict):
        raise ValueError("対象銘柄が1件に特定できません")
    record = items[0]
    check_name(fid, str(record.get("fund_name", "")))
    if record.get("fund_cd") is not None and str(record["fund_cd"]).strip() != cfg["fund_cd"]:
        raise ValueError("ファンドコードが一致しません")
    nav = int(str(record.get("nav", "")).replace(",", ""))
    return make_quote(fid, str(record.get("base_date", "")), nav,
                      "三菱UFJアセットマネジメント公式API", url)


def from_manager_chart(fid: str) -> dict:
    """Fallback using manager's public historical chart data for this fund code."""
    cfg = FUNDS[fid]
    url = CHART.format(cfg["fund_cd"])
    payload = json.loads(fetch_text(url))
    rows = payload.get("ROWS") if isinstance(payload, dict) else None
    if not isinstance(rows, list) or len(rows) < 3:
        raise ValueError("運用会社の公開価格履歴を取得できません")
    parsed: dict[str, int] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        day = str(row.get("BASE_DATE") or "").strip()
        raw = str(row.get("BASE_PRICE") or "").replace(",", "").strip()
        if re.fullmatch(r"20\d{6}", day) and re.fullmatch(r"\d+(?:\.0+)?", raw):
            nav = int(float(raw))
            if day in parsed and parsed[day] != nav:
                raise ValueError("同じ基準日に複数の価格があります")
            parsed[day] = nav
    if len(parsed) < 3:
        raise ValueError("公開価格履歴を検証できません")
    latest = max(parsed)
    return make_quote(fid, latest, parsed[latest],
                      "三菱UFJアセットマネジメント公開チャート履歴", url)


class VisibleText(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.values: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in ("script", "style"):
            self.skip += 1

    def handle_endtag(self, tag: str) -> None:
        if tag in ("script", "style") and self.skip:
            self.skip -= 1

    def handle_data(self, data: str) -> None:
        if not self.skip:
            self.values.append(data.strip())


def from_sbi_page(fid: str) -> dict:
    cfg = FUNDS[fid]
    url = FALLBACK.format(cfg["association_cd"])
    content = fetch_text(url)
    parser = VisibleText()
    parser.feed(content)
    readable = "\n".join(part for part in parser.values if part)
    check_name(fid, readable)
    if "基準価額" not in readable or "年月日" not in readable:
        raise ValueError("SBIの基準価額一覧ではありません")
    matches = re.findall(r"(?<!\d)(20\d{2}/\d{2}/\d{2})\s+([\d,]{4,9})\s*円", readable)
    if len(matches) < 3:
        raise ValueError("基準価額の履歴を3件以上確認できません")
    values: dict[str, set[int]] = {}
    for day, nav_str in matches:
        values.setdefault(day, set()).add(int(nav_str.replace(",", "")))
    if any(len(items) != 1 for items in values.values()):
        raise ValueError("同じ日付に異なる価格があります")
    latest = max(values, key=lambda day: day.replace("/", ""))
    return make_quote(fid, latest, next(iter(values[latest])),
                      "SBI証券・公開基準価額一覧（代替）", url)


def visible_parts(html: str) -> list[str]:
    parser = VisibleText()
    parser.feed(html)
    return [part for part in parser.values if part]


def from_rakuten_page(fid: str) -> dict:
    url = RAKUTEN.format(FUNDS[fid]["isin"])
    content = fetch_text(url)
    # Validate the page title, not a reference to the fund elsewhere on the page.
    title = re.search(r"<title\b[^>]*>(.*?)</title>", content, re.I | re.S)
    if not title:
        raise ValueError("楽天証券のファンド名を確認できません")
    check_name(fid, " ".join(visible_parts(title[1])))
    history = re.search(
        r"<h3\b[^>]*>\s*<span>基準価額の推移</span>\s*</h3>\s*"
        r"(?:<!--.*?-->\s*)*<table\b[^>]*>(.*?)</table>",
        content, re.I | re.S,
    )
    if not history:
        raise ValueError("楽天証券の基準価額推移を確認できません")
    rows = re.findall(
        r"(20\d{2})年(\d{2})月(\d{2})日\n([\d,]+)\s*円",
        "\n".join(visible_parts(history[1])),
    )
    values: dict[str, set[int]] = {}
    for y, m, d, price in rows:
        values.setdefault(f"{y}-{m}-{d}", set()).add(int(price.replace(",", "")))
    if len(values) < 3 or any(len(items) != 1 for items in values.values()):
        raise ValueError("楽天証券の基準価額履歴を検証できません")
    latest = max(values)
    return make_quote(fid, latest, next(iter(values[latest])),
                      "楽天証券・公開基準価額の推移", url)


def from_wcm_manager(fid: str) -> dict:
    rows = [row for row in csv.reader(fetch_text(WCM_CSV).splitlines()) if row]
    if len(rows) < 5 or rows[0][0].strip() != "171514" or len(rows[0]) < 2:
        raise ValueError("WCM公式CSVのファンド番号を確認できません")
    check_name(fid, rows[0][1])
    if len(rows[1]) < 2 or [clean_name(x) for x in rows[1][:2]] != ["年月日", "基準価額(円)"]:
        raise ValueError("WCM公式CSVの基準価額列を確認できません")
    values: dict[str, set[int]] = {}
    for row in rows[2:]:
        if len(row) >= 2 and re.fullmatch(r"20\d{2}/\d{2}/\d{2}", row[0].strip()):
            raw = row[1].strip().replace(",", "")
            if raw.isdecimal():
                values.setdefault(row[0].strip(), set()).add(int(raw))
    if len(values) < 3 or any(len(items) != 1 for items in values.values()):
        raise ValueError("WCM公式CSVの基準価額履歴を検証できません")
    latest = max(values)
    return make_quote(fid, latest, next(iter(values[latest])),
                      "朝日ライフ アセットマネジメント・公式基準価額CSV", WCM_CSV)


def from_sbi_etf(fid: str) -> dict:
    parts = [unicodedata.normalize("NFKC", part) for part in visible_parts(fetch_text(ETF_SBI))]
    identities = [parts[i-1] for i, part in enumerate(parts) if i and part == "(563A)"]
    if len(identities) != 1:
        raise ValueError("SBI証券の563A銘柄見出しを確認できません")
    check_name(fid, identities[0])
    # The first quote follows the instrument header. Require the exchange's
    # closing marker C and the 15:30 JST timestamp; never use later PTS prices.
    start = parts.index("(563A)")
    quote = " ".join(parts[parts.index("現在値", start):][:9])
    m = re.match(
        r"^現在値\s+([\d,]+)\s*[↑↓]?\s*C\s*"
        r"\((\d{2})/(\d{2})/(\d{2})\s+15:30\)\s+前日比(?:\s|$)",
        quote,
    )
    if not m:
        # Before the next session, SBI resets the live quote. Its explicitly
        # dated previous close is still an exchange close, not an intraday/PTS quote.
        market = parts[start:parts.index("現在値", start)]
        if not any(p.startswith("東証ETF") for p in market):
            raise ValueError("563Aの取引市場を確認できません")
        panel = " ".join(parts[parts.index("現在値", start):][:42])
        prior = re.search(
            r"前日終値\s+([1-9][0-9,]*)\s+\((\d{2})/(\d{2})/(\d{2})\)\s+高値(?:\s|$)", panel
        )
        if not prior:
            raise ValueError("563Aの東証終値・基準日を確認できません")
        p, yy, mm, dd = prior.groups()
        close_day = check_day(f"20{yy}-{mm}-{dd}")
        tokyo_today = dt.datetime.now(dt.timezone(dt.timedelta(hours=9))).date()
        if not dt.date(2026, 4, 23) <= close_day < tokyo_today or close_day.weekday() > 4:
            raise ValueError("563Aの前営業日終値の日付が不正です")
        return make_quote(fid, close_day.isoformat(), int(p.replace(",", "")),
                          "SBI証券・東証終値（1口、前日終値欄）", ETF_SBI)
    price, y, month, day = m.groups()
    result=make_quote(fid, f"20{y}-{month}-{day}", int(price.replace(",", "")),
                      "SBI証券・東証終値（1口）", ETF_SBI)
    prior=re.search(r"前日終値\s+([1-9][0-9,]*)\s+\((\d{2})/(\d{2})/(\d{2})\)", " ".join(parts[start:start+60]))
    if prior:
        p, yy, mm, dd=prior.groups()
        prior_day=check_day(f"20{yy}-{mm}-{dd}").isoformat()
        if "2026-04-23"<=prior_day<result["date"]:
            result.update(previousCloseDate=prior_day,previousClose=int(p.replace(",","")))
    return result


def fetch_quote(fid: str) -> dict:
    failures = []
    cfg = FUNDS[fid]
    if cfg.get("unit") == "perunit":
        methods = (from_sbi_etf,)
    elif fid == "wcm":
        methods = (from_wcm_manager, from_sbi_page)
    elif "fund_cd" in cfg:
        methods = (from_official, from_manager_chart, from_sbi_page)
    else:
        methods = (from_rakuten_page, from_sbi_page)
    for method in methods:
        try:
            return method(fid)
        except Exception as exc:
            failures.append(f"{method.__name__}: {type(exc).__name__}: {exc}")
    raise ValueError(" / ".join(failures))


def main() -> int:
    previous: dict[str, dict] = {}
    if OUT.exists():
        try:
            raw = json.loads(OUT.read_text(encoding="utf-8"))
            for quote in raw.get("quotes", []):
                if (isinstance(quote, dict) and quote.get("fundId") in FUNDS
                        and quote.get("unit") == FUNDS[quote["fundId"]].get("unit", "per10000")
                        and isinstance(quote.get("price"), int)
                        and isinstance(quote.get("date"), str)):
                    previous[quote["fundId"]] = quote
        except (OSError, ValueError, TypeError, AttributeError) as exc:
            print("ERROR: 既存のprices.jsonを読み取れません:", exc, file=sys.stderr)
            return 1
    else:
        print("WARNING: 既存のprices.jsonがありません", file=sys.stderr)

    quotes = previous.copy()
    changed = 0
    for fid in FUNDS:
        try:
            quote = fetch_quote(fid)
            before = previous.get(fid)
            if before and before["date"] > quote["date"]:
                print(fid, "新しい既存価格を維持", before["date"])
                continue
            if before and before["date"] == quote["date"]:
                if before["price"] != quote["price"]:
                    raise ValueError("同じ基準日なのに価格が異なります")
                if quote.get("previousCloseDate") and not before.get("previousCloseDate"):
                    quotes[fid] = quote
                    changed += 1
                print(fid, "確認済み・変更なし", quote["date"])
                continue
            if before:
                gap = (dt.date.fromisoformat(quote["date"]) -
                       dt.date.fromisoformat(before["date"])).days
                if gap <= 10 and not 0.8 <= quote["price"] / before["price"] <= 1.2:
                    raise ValueError("価格変化が20%を超え、更新を保留します")
            quotes[fid] = quote
            changed += 1
            print(fid, "更新", quote["date"], quote["price"], quote["source"])
        except Exception as exc:
            print(fid, "取得不可・既存値を維持:", exc, file=sys.stderr)

    if not quotes:
        print("ERROR: 有効な公開価格がないため更新を中止", file=sys.stderr)
        return 1
    if changed:
        doc = {
            "schemaVersion": 1,
            "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            "quotes": [quotes[fid] for fid in FUNDS if fid in quotes],
        }
        OUT.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"公開価格: {len(quotes)}件 / 新規更新: {changed}件 / 自動更新対象: {len(FUNDS)}銘柄")
    if changed == 0:
        print("NOTICE: 基準価額は更新されていません。取得先と公開元を確認してください")
    return 0


if __name__ == "__main__":
    sys.exit(main())
