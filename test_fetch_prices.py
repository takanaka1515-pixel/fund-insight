import datetime as dt
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

import fetch_prices as quotes


class QuoteTests(unittest.TestCase):
    def setUp(self):
        self.today = dt.datetime.now(dt.timezone(dt.timedelta(hours=9))).date()

    def test_nav_reads_fully_dated_history_and_rejects_wrong_class(self):
        title = "次世代通信関連 世界株式戦略ファンド（予想分配金提示型）"
        rows = "".join(
            f"<tr><th>{(self.today-dt.timedelta(days=i)).strftime('%Y年%m月%d日')}</th><td>{price:,}円</td></tr>"
            for i, price in enumerate((22365, 22151, 22000))
        )
        html = (
            f"<title>{title} | 投資信託 | 楽天証券</title>"
            '<h3 class="heading"><span>基準価額の推移</span></h3>'
            f"<!-- history --><table><tbody>{rows}</tbody></table>"
        )
        with patch.object(quotes, "fetch_text", return_value=html):
            result = quotes.from_rakuten_page("the5g")
        self.assertEqual((result["date"], result["unit"], result["price"]),
                         (self.today.isoformat(), "per10000", 22365))
        with patch.object(quotes, "fetch_text",
                          return_value=html.replace("予想分配金提示型", "資産成長型")):
            with self.assertRaises(ValueError):
                quotes.from_rakuten_page("the5g")

    def test_wcm_uses_nav_column_not_reinvested_column(self):
        rows = [f"{(self.today-dt.timedelta(days=i)):%Y/%m/%d},10795,22634" for i in range(3)]
        raw = "171514,ＷＣＭ 世界成長株厳選ファンド（予想分配金提示型）\n"
        raw += "年月日,基準価額（円）,基準価額（税引前分配金再投資）（円）\n" + "\n".join(rows)
        with patch.object(quotes, "fetch_text", return_value=raw):
            result = quotes.from_wcm_manager("wcm")
        self.assertEqual((result["date"], result["price"], result["unit"]),
                         (self.today.isoformat(), 10795, "per10000"))

    def test_etf_requires_exchange_close_and_rejects_wrong_code(self):
        stamp = self.today.strftime("%y/%m/%d")
        html = (
            '<h3>グローバルＸ ＮＡＳＤＡＱ１００・デイリー・カバード・コール ＥＴＦ</h3>'
            f'<span>（563A）</span>現在値<span>934</span><b>↓</b>C<span>({stamp}&nbsp;15:30)</span>'
            '<th>前日比</th><span>-20</span><h4>PTS株価</h4>現在値<b>942</b>'
        )
        with patch.object(quotes, "fetch_text", return_value=html):
            result = quotes.from_sbi_etf("563a")
        self.assertEqual((result["date"], result["unit"], result["price"]),
                         (self.today.isoformat(), "perunit", 934))
        for wrong in (html.replace("</b>C", "</b>"), html.replace("15:30", "12:45"),
                      html.replace("563A", "435A")):
            with patch.object(quotes, "fetch_text", return_value=wrong):
                with self.assertRaises(ValueError):
                    quotes.from_sbi_etf("563a")

    def test_failed_and_older_quotes_keep_both_existing_funds(self):
        older = (self.today-dt.timedelta(days=1)).isoformat()
        def quote(fid, price, day=None):
            return quotes.make_quote(fid, day or self.today.isoformat(), price, "test", "https://example.com")
        original = [quote("sp500", 43929), quote("allcountry", 37124)]
        def fetch(fid):
            if fid == "sp500":
                return quote(fid, 44000, older)
            if fid == "563a":
                return quote(fid, 934)
            raise ValueError("unavailable")
        with tempfile.TemporaryDirectory() as tmp:
            out = pathlib.Path(tmp) / "prices.json"
            out.write_text(json.dumps({"quotes": original}), encoding="utf-8")
            with patch.object(quotes, "OUT", out), patch.object(quotes, "fetch_quote", side_effect=fetch):
                self.assertEqual(quotes.main(), 0)
            saved = json.loads(out.read_text(encoding="utf-8"))["quotes"]
        self.assertEqual(saved[:2], original)
        self.assertEqual(saved[-1]["price"], 934)


if __name__ == "__main__":
    unittest.main()
