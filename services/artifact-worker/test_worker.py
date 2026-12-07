import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

import fitz
from openpyxl import load_workbook

spec = importlib.util.spec_from_file_location("worker", Path(__file__).with_name("worker.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class ArtifactRegression(unittest.TestCase):
    def test_wide_salary_tables_preserve_numbers_as_readable_record_fields(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "wide-salaries.pdf"
            header = ["编号", "公司", "岗位", "城市", "经验", "薪酬原文", "月薪下限", "月薪上限", "薪数", "来源", "日期", "性质"]
            row = ["GZ-01", "广州公开招聘单位", "人工智能算法工程师", "广州", "3-5年", "25-45K/月", "25,000", "45,000", "13", "https://example.org/jobs/verified", "2026-11-13", "已发布实际数据"]
            source = "# 薪酬明细\n\n|" + "|".join(header) + "|\n|" + "|".join(["---"] * len(header)) + "|\n|" + "|".join(row) + "|"
            worker.create_pdf(source, path, "Wide salaries")
            with fitz.open(path) as document:
                text = "\n".join(page.get_text() for page in document)
                for value in row:
                    self.assertIn(value, text)
                for page in document:
                    for word in page.get_text("words"):
                        self.assertLessEqual(word[2], page.rect.width - 12)
                        self.assertGreaterEqual(word[0], 12)

    def test_multisheet_preserves_complete_detail_and_reports_actual_shape(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "report.xlsx"
            sheets = [{"name": name, "columns": ["ID", "Cents"], "rows": [[f"F{i:03}", i] for i in range(27)]}
                      for name in ["Summary", "Orders", "Refunds", "Fees", "Anomalies"]]
            worker.create_xlsx(json.dumps({"sheets": sheets}), path, "Report")
            book = load_workbook(path)
            self.assertEqual(book.sheetnames, [sheet["name"] for sheet in sheets])
            self.assertEqual(list(book["Fees"].values)[1:], [tuple(row) for row in sheets[3]["rows"]])
            actual = worker.validate_output(path, "xlsx")
            self.assertEqual(actual["sheet_count"], 5)
            self.assertEqual(actual["sheets"][3], {"name": "Fees", "row_count": 27, "columns": ["ID", "Cents"]})
            book.close()
            worker.create_xlsx(json.dumps({"columns": ["Cents"], "rows": [[27]]}), path, "Legacy")
            self.assertEqual(worker.validate_output(path, "xlsx")["sheet_names"], ["Legacy"])

    def test_duplicate_sheet_names_do_not_silently_rename(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaises(SystemExit):
                worker.create_xlsx(json.dumps({"sheets": [{"name": name, "columns": ["A"], "rows": [[1]]} for name in ["Fees", "fees"]]}), Path(root)/"bad.xlsx", "Report")

    def test_pdf_tables_fullwidth_punctuation_and_identifiers(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "report.pdf"
            source = '# 对账（人工测试）：TEST DATA ONLY\n\n## 金额与费用\n\n| 字段 | 金额（分） |\n|---|---:|\n| revenue_cents | 133604 |\n'
            source += '\n'.join(f'| F{i:03} | {i} |' for i in range(150))
            source += '\n\n## 结论\n\n已完成（费用明细完整），不是汇总替代。'
            worker.create_pdf(source, path, "Report")
            with fitz.open(path) as doc:
                text = '\n'.join(page.get_text() for page in doc)
                self.assertIn('revenue_cents', text)
                self.assertIn('（人工测试）', text)
                self.assertIn('F149', text)
                self.assertNotIn('\x00', text)
                self.assertNotIn('|---', text)
                self.assertGreater(len(doc), 1)
                self.assertGreater(sum(len(page.get_drawings()) for page in doc), 10)
                for page in doc:
                    self.assertFalse(page.get_text().strip().endswith('结论'), 'Heading must stay with the following text')

    def test_pdf_links_are_clickable_for_markdown_and_plain_urls(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "links.pdf"
            source = "# 来源\n\n岗位列表：https://example.org/jobs?city=shenzhen&source=demo.\n\n| 城市 | 来源 |\n|---|---|\n| 深圳 | [岗位详情](https://example.org/shenzhen?city=shenzhen&source=table) |\n\n[https://example.org/direct?city=beijing](https://example.org/direct?city=beijing)"
            worker.create_pdf(source, path, "Links")
            with fitz.open(path) as document:
                text = "\n".join(page.get_text() for page in document)
                links = {link["uri"] for page in document for link in page.get_links() if link.get("uri")}
                self.assertIn("岗位详情 (https://example.org/shenzhen?city=shenzhen&source=table)", text)
                self.assertEqual(text.count("https://example.org/direct?city=beijing"), 1)
                self.assertEqual(links, {
                    "https://example.org/jobs?city=shenzhen&source=demo",
                    "https://example.org/shenzhen?city=shenzhen&source=table",
                    "https://example.org/direct?city=beijing",
                })

    def test_pdf_table_breaks_render_without_interpreting_other_html(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "breaks.pdf"
            worker.create_pdf("| Evidence |\n|---|\n| First<br />Second <b>literal</b> |", path, "Evidence")
            with fitz.open(path) as document:
                text = document[0].get_text()
                self.assertIn("First\nSecond", text)
                self.assertIn("<b>literal</b>", text)
                self.assertNotIn("<br", text)

    def test_pdf_blank_lines_do_not_separate_heading_from_table(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "pagination.pdf"
            for count in range(18, 34):
                source = ('正文段落。\n\n' * count) + '## 明细行数与来源\n\n'
                source += '| 明细表 | 行数 |\n|---|---:|\n| Orders | 27 |\n| Fees | 27 |\n'
                worker.create_pdf(source, path, "Pagination")
                with fitz.open(path) as doc:
                    for page in doc:
                        self.assertFalse(page.get_text().strip().endswith('明细行数与来源'),
                                         f'Heading was orphaned with {count} preceding paragraphs')


if __name__ == '__main__':
    unittest.main()
