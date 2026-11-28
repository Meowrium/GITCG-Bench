# 把 compare-online-vs-offline.md 里的每张表导出为一个工作表。
# 用法：python md2xlsx.py compare-online-vs-offline.md 输出.xlsx
import re
import sys

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

SRC, DST = sys.argv[1], sys.argv[2]

HEADING = re.compile(r"^(#{2,3})\s+(.*)$")
BAD = re.compile(r'[\[\]:*?/\\]')


def clean(cell):
    cell = cell.strip()
    cell = re.sub(r"^\*\*(.*)\*\*$", r"\1", cell)
    return cell


tables = []
heading = ""
rows = []
for line in open(SRC, encoding="utf-8"):
    line = line.rstrip("\n")
    m = HEADING.match(line)
    if m:
        if rows:
            tables.append((heading, rows))
            rows = []
        heading = m.group(2).strip()
        continue
    if line.startswith("|"):
        cells = [clean(c) for c in line.strip().strip("|").split("|")]
        if all(set(c) <= set("-: ") for c in cells):
            continue
        rows.append(cells)
    elif rows:
        tables.append((heading, rows))
        rows = []
if rows:
    tables.append((heading, rows))

wb = Workbook()
wb.remove(wb.active)
head_fill = PatternFill("solid", fgColor="DDE6F0")

for idx, (head, rows) in enumerate(tables, 1):
    name = BAD.sub(" ", head or "表")
    name = f"{idx:02d} {name}"[:31]
    ws = wb.create_sheet(name)
    width = max(len(r) for r in rows)
    for r_i, row in enumerate(rows, 1):
        for c_i in range(width):
            val = row[c_i] if c_i < len(row) else ""
            cell = ws.cell(row=r_i, column=c_i + 1, value=val)
            cell.alignment = Alignment(wrap_text=True, vertical="top")
            if r_i == 1:
                cell.font = Font(bold=True)
                cell.fill = head_fill
    for c_i in range(width):
        longest = max((len(r[c_i]) for r in rows if c_i < len(r)), default=8)
        ws.column_dimensions[get_column_letter(c_i + 1)].width = min(max(12, longest * 1.6), 60)
    ws.freeze_panes = "A2"
    ws.sheet_view.zoomScale = 90

wb.save(DST)
print(f"sheets={len(tables)} -> {DST}")
