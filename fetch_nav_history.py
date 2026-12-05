"""Refresh public daily prices used by the private, browser-only CSV charts."""
from __future__ import annotations

import csv
import datetime as dt
import json
import re
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from fetch_prices import visible_parts

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "nav_history.json"
BANK = "https://fs.bk.mufg.jp/webasp/mufg/fund/detail/chart/csv/"
INVESCO = "https://apl.wealthadvisor.jp/xml/chart/funddata/1999010702.xml"
DIVDEVELOP = "https://apl.wealthadvisor.jp/xml/chart/funddata/2016020901.xml"
DIVDEVELOP_TAIL = "https://www.rakuten-sec.co.jp/web/fund/detail/?ID=JP90C000CTF9"
INVESCO_DETAILS = "https://apl.wealthadvisor.jp/webasp/invesco/fund/data/FundDetail.json"
SOURCES = {
    "sp500": (BANK + "m00355320.csv", "2018-07-03"),
    "allcountry": (BANK + "m00355920.csv", "2018-10-31"),
    "wcm": ("https://www.alamco.co.jp/fund/csv/171514_price.csv", "2021-10-13"),
    "the5g": ("https://www.smtam.jp/chart_data/510182/510182.csv", "2021-05-10"),
    "bull43": ("https://www.rakuten-toushin.co.jp/assets/csv/chart_100019.csv", "2015-10-07"),
    "invesco": (INVESCO, "1999-01-07"),
    "divdevelop": (DIVDEVELOP, "2016-02-09"),
}
HEADER = {"年月日", "基準日", "日付"}
PRICE = {"基準価額", "基準価額(円)"}


def read(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=18) as f:
        data = f.read(4_000_001)
    if len(data)>4_000_000:
        raise ValueError("response too large")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("cp932")


def norm(x: str) -> str:
    return unicodedata.normalize("NFKC", x).strip()


def point(data: dict, d: dt.date, amount: str) -> None:
    value = norm(str(amount)).replace(",", "")
    if not re.fullmatch(r"[1-9][0-9]{0,7}", value):
        raise ValueError("invalid NAV")
    day = d.isoformat()
    if day in data and data[day] != int(value):
        raise ValueError("conflicting prices for the same day")
    data[day] = int(value)


def parse_csv(code: str, text: str) -> dict:
    rows = csv.reader(text.splitlines())
    header = [norm(x) for x in next(rows)]
    if code == "wcm":
        if header[0] != "171514" or "予想分配金提示型" not in header[1]:
            raise ValueError("unexpected WCM share class")
        header = [norm(x) for x in next(rows)]
    if not (header[0] in HEADER and header[1] in PRICE):
        raise ValueError("unrecognized plain NAV column")
    data = {}
    for row in rows:
        if not row or not row[0].strip():
            continue
        point(data, dt.date.fromisoformat(row[0].strip().replace("/", "-")), row[1])
    return data


def parse_wa(code: str, text: str) -> dict:
    if "<!DOCTYPE" in text.upper() or "<!ENTITY" in text.upper():
        raise ValueError("unexpected document declaration")
    fund = ET.fromstring(text).find("fund")
    codes={"invesco":("1999010702", r"インベスコ\s*世界厳選株式<H無>\(毎月決算型\)"),
           "divdevelop":("2016020901", r"先進国好配当株式ファンド\(3[ヵカか]月決算型\)") }
    fund_code, pattern = codes[code]
    name = norm(fund.get("name", "")) if fund is not None else ""
    if fund is None or fund.get("code") != fund_code or not re.fullmatch(pattern, name):
        raise ValueError("unexpected XML share class")
    data = {}
    for row in fund.iter("day"):
        if not row.get("price", "").strip():
            continue  # Chart includes weekends and holidays with an empty price.
        point(data, dt.date(int(row.get("year")), int(row.get("month")), int(row.get("value"))), row.get("price"))
    return data


def latest_divdevelop(text: str) -> dict:
    title=re.search(r"<title\b[^>]*>(.*?)</title>",text,re.I|re.S)
    if title is None or not re.match(r"先進国好配当株式ファンド\(3[ヵカか]月決算型\)\s*\|",
        norm(" ".join(visible_parts(title[1])))):
        raise ValueError("unexpected Rakuten fund title")
    table=re.search(r"<h3\b[^>]*>\s*<span>基準価額の推移</span>\s*</h3>\s*"
        r"(?:<!--.*?-->\s*)*<table\b[^>]*>(.*?)</table>",text,re.I|re.S)
    if table is None:
        raise ValueError("missing plain NAV table")
    data={}
    for y,m,d,p in re.findall(r"(20\d{2})年(\d{2})月(\d{2})日\n([\d,]+)\s*円",
        "\n".join(visible_parts(table[1]))):
        point(data,dt.date(int(y),int(m),int(d)),p)
    if len(data)<3:
        raise ValueError("insufficient NAV history")
    return dict(sorted(data.items()))


def fetch(item: tuple) -> tuple:
    code, (url, first_day) = item
    try:
        payload = read(url)
        data = parse_wa(code, payload) if code in {"invesco", "divdevelop"} else parse_csv(code, payload)
        if len(data)<200 or min(data) != first_day or max(data) > dt.date.today().isoformat():
            raise ValueError("unexpected history coverage")
        if code == "invesco":
            # The manager's latest data can be one session ahead of the chart.
            try:
                j = json.loads(read(INVESCO_DETAILS))
                f, = [r for r in j["FundList"] if r.get("TstarCd")=="312901" and r.get("MsFundCd")=="1999010702"]
                if "為替ヘッジなし" not in f["FundName"] or "毎月決算型" not in f["FundName"]:
                    raise ValueError("unexpected latest share class")
                d = dt.datetime.strptime(j["KijyunDate"], "%Y%m%d").date()
                if max(data)<d.isoformat()<=dt.date.today().isoformat():
                    point(data,d,f["KIJYUNKAGAKU"])
            except (OSError, ValueError, KeyError, TypeError):
                pass
        if code == "divdevelop":
            # The history XML omits the newest session until the following day.
            try:
                tail = latest_divdevelop(read(DIVDEVELOP_TAIL))
                for day, price in tail.items():
                    if max(data) < day <= dt.date.today().isoformat():
                        point(data, dt.date.fromisoformat(day), price)
            except (OSError, ValueError, KeyError, TypeError):
                pass
        return code,(url,data)
    except (OSError, ValueError, KeyError, ET.ParseError, IndexError, StopIteration, TypeError) as e:
        print(f"{code}: {e}; keeping previously verified values")
        return code,None


def main() -> None:
    try:
        previous=json.loads(OUT.read_text(encoding="utf-8"))
        series=previous.get("series",{}) if previous.get("schemaVersion")==1 else {}
    except (OSError, ValueError, TypeError):
        series={}
    with ThreadPoolExecutor(max_workers=6) as pool:
        for code, result in pool.map(fetch,SOURCES.items()):
            if result is None:
                continue
            url,data=result
            old=dict(series.get(code,{}).get("prices",[]))
            old.update(data)
            series[code]={"unit":10000,"source":url,"prices":sorted(old.items())}
            print(f"{code}: {len(data)} verified days, {max(data)}")
    # For ETF prices, archive only the exchange close from the existing verified public feed.
    try:
        latest = json.loads((ROOT/"prices.json").read_text(encoding="utf-8"))
        for q in latest.get("quotes",[]):
            if q.get("fundId")!="563a" or q.get("unit")!="perunit" or "終値" not in q.get("source",""):
                continue
            day=dt.date.fromisoformat(q["date"])
            if day>dt.date.today():
                continue
            data=dict(series.get("563a",{}).get("prices",[]))
            if day.isoformat() not in data:
                point(data,day,q["price"])
            series["563a"]={"unit":1,"source":q.get("sourceUrl",""),"prices":sorted(data.items())}
    except (OSError, ValueError, TypeError, KeyError):
        pass
    OUT.write_text(json.dumps({"schemaVersion":1,"series":series},ensure_ascii=False,separators=(",",":"),sort_keys=True)+"\n",encoding="utf-8")


if __name__=="__main__":
    main()
