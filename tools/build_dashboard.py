#!/usr/bin/env python3
"""Refresh the screener dashboard with the newest nightly report.

The dashboard page (docs/index.html) carries a build-time snapshot of one
report inside its <script id="report-data"> JSON block. This script parses the
newest file in reports/ (or one you name) and replaces just that block, so the
page stays a single self-contained file and re-running is idempotent.

    python3 tools/build_dashboard.py                   # newest report -> docs/index.html
    python3 tools/build_dashboard.py --report reports/2026-12-04.md
    python3 tools/build_dashboard.py --out /tmp/dash.html
    python3 tools/build_dashboard.py --check           # verify without writing

Exit status is non-zero when the report cannot be parsed into candidates.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# Reports land in reports/ in the pts-reports repo; the pipeline in this repo
# writes them to data/reports/. Search both so no flag is needed either way.
REPORT_DIRS = (
    ROOT / "reports",
    ROOT / "data" / "reports",
    ROOT.parent / "data" / "reports",
)
PAGE = ROOT / "docs" / "index.html"

BLOCK = re.compile(
    r'(<script id="report-data" type="application/json">)(.*?)(</script>)', re.S
)
DATE_STEM = re.compile(r"^(\d{4}-\d{2}-\d{2})$")
LOADER_TAG = '<script src="app.js"></script>'


def wire_loader(html: str) -> str:
    """Make sure the rendered page pulls in the live loader (idempotent)."""
    if LOADER_TAG in html:
        return html
    return html.replace("</body>", LOADER_TAG + "\n</body>", 1)


def cells(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def parse_number(raw: str) -> float | None:
    text = (raw or "").replace("$", "").replace("%", "").replace(",", "").strip()
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def parse_money(raw: str) -> float | None:
    text = (raw or "").replace("$", "").replace(",", "").replace("~", "").strip()
    match = re.match(r"^(-?\d+(?:\.\d+)?)([BMK]?)", text)
    if not match:
        return None
    return float(match.group(1)) * {"": 1, "K": 1e3, "M": 1e6, "B": 1e9}[match.group(2)]


def newest_report() -> Path:
    dated = [
        path
        for folder in REPORT_DIRS
        for path in folder.glob("*.md")
        if DATE_STEM.match(path.stem)
    ]
    if not dated:
        searched = ", ".join(str(folder) for folder in REPORT_DIRS)
        raise SystemExit(f"no YYYY-MM-DD.md reports in {searched}")
    return max(dated, key=lambda p: (p.stem, str(p)))


def parse_report(path: Path) -> dict:
    lines = path.read_text(encoding="utf-8").splitlines()
    title = lines[0].lstrip("# ").strip() if lines else ""
    date_match = re.search(r"\d{4}-\d{2}-\d{2}", title)

    meta: list[str] = []
    notice = ""
    funnel: list[dict] = []
    signals: list[dict] = []
    candidates: list[dict] = []
    filings: dict[str, list[dict]] = {}
    section = ""
    ticker: str | None = None

    analyst: dict = {"summary": "", "flagged": [], "companies": []}
    company: dict | None = None
    mode = ""
    in_details = False

    def link_item(text: str) -> dict:
        """Split 'claim ([10-Q 2026-12-04, MD&A](https://...))' into text + source."""
        found = re.match(r"^(.*?)\s*\(\[(.+?)\]\((.+?)\)\)\s*$", text)
        if found:
            return {"text": found.group(1), "ref": found.group(2), "url": found.group(3)}
        return {"text": text, "ref": "", "url": ""}

    def analyst_line(raw: str) -> None:
        nonlocal company, mode, in_details
        text = raw.strip()
        if in_details:
            if text == "</details>":
                in_details = False
            elif company is not None and text.startswith("- "):
                company["removed"].append(text[2:].strip())
            return
        if text.startswith("<details"):
            in_details = True
            return
        if company is None:
            if text.startswith("Red flags raised for:"):
                analyst["flagged"] = [t.strip() for t in text[21:].split(",") if t.strip()]
            elif text and not analyst["summary"]:
                analyst["summary"] = text
            return
        if text.startswith("Validation:") or text.startswith("- Validation:"):
            company["validation"] = re.sub(r"^-?\s*Validation:\s*", "", text)
            return
        flag = re.match(r"^- \*\*Red flag \((\w+)\):\s*(.+?)\*\*\s*(.*)$", text)
        if flag:
            company["redFlags"].append(
                {"severity": flag.group(1), "name": flag.group(2), "text": flag.group(3), "claims": []}
            )
            mode = "flag"
            return
        labelled = re.match(r"^- \*\*(.+?):\*\*\s*(.*)$", text)
        if labelled:
            label, body = labelled.group(1).strip(), labelled.group(2).strip()
            if label == "Key facts":
                mode = "facts"
                return
            if label == "Open questions":
                company["openQuestions"] = body
                mode = "open"
                return
            company["fields"].append({"label": label, "text": body})
            mode = "field"
            return
        if text.startswith("- "):
            item = text[2:].strip()
            if mode == "facts":
                company["facts"].append(link_item(item))
            elif mode == "flag" and company["redFlags"]:
                company["redFlags"][-1]["claims"].append(link_item(item))
            elif mode == "open":
                company["openQuestions"] += (" " if company["openQuestions"] else "") + item
            elif mode == "field" and company["fields"]:
                company["fields"][-1]["text"] += " " + item
            return
        if text:
            company["blurb"] = (company["blurb"] + " " + text) if company["blurb"] else text

    for line in lines:
        if line.startswith("## "):
            section = line[3:].strip()
            ticker = None
            continue
        if line.startswith("### "):
            heading = line[4:].strip()
            if section == "Filings analyst":
                found = re.match(r"^(\d+)\.\s*(\S+)", heading)
                company = (
                    {
                        "rank": int(found.group(1)),
                        "ticker": found.group(2),
                        "blurb": "",
                        "fields": [],
                        "redFlags": [],
                        "facts": [],
                        "openQuestions": "",
                        "validation": "",
                        "removed": [],
                    }
                    if found
                    else None
                )
                if company is not None:
                    analyst["companies"].append(company)
                mode = ""
                continue
            if section == "Filings pulled":
                ticker = heading
                filings.setdefault(ticker, [])
            continue
        if section == "Filings analyst":
            analyst_line(line)
            continue
        if not meta and line.startswith("Run "):
            meta = [p.strip().replace("`", "") for p in line.split("·") if p.strip()]
            continue
        if not notice and line and not line.startswith(("#", "|", "-", "Run ")):
            notice = line.strip()
        if section == "Funnel" and line.startswith("|"):
            row = cells(line)
            if len(row) == 2 and row[1].isdigit():
                funnel.append({"stage": row[0], "count": int(row[1])})
            continue
        if section == "Candidates" and line.startswith("|"):
            row = cells(line)
            if len(row) == 12 and row[0].isdigit():
                candidates.append(
                    {
                        "rank": int(row[0]),
                        "ticker": row[1],
                        "score": parse_number(row[2]),
                        "signals": [s.strip() for s in row[3].split(",") if s.strip()],
                        "close": parse_number(row[4]),
                        "chg": parse_number(row[5]),
                        "gap": parse_number(row[6]),
                        "rvol": parse_number(row[7]),
                        "rsi": parse_number(row[8]),
                        "mcap": parse_money(row[9]),
                        "mcapLabel": row[9],
                        "earnings": row[10],
                        "insider": parse_money(row[11]),
                    }
                )
            continue
        if section == "Filings pulled" and ticker:
            link = re.match(r"^-\s+\[(.+?)\]\((.+?)\)", line)
            if link:
                filings[ticker].append({"label": link.group(1), "url": link.group(2)})

    for line in lines:
        if line.startswith("Signal counts among filtered names:"):
            for part in line.split(":", 1)[1].split(","):
                found = re.match(r"^(\w+)\s+(\d+)$", part.strip())
                if found:
                    signals.append({"name": found.group(1), "count": int(found.group(2))})

    signals.sort(key=lambda s: s["count"], reverse=True)
    candidates.sort(key=lambda c: c["rank"])
    date = date_match.group(0) if date_match else path.stem

    return {
        "title": title,
        "date": date,
        "meta": meta,
        "notice": notice,
        "sourceUrl": f"https://github.com/RHoover13/pts-reports/blob/main/reports/{path.name}",
        "funnel": funnel,
        "signals": signals,
        "candidates": candidates,
        "filings": filings,
        "analyst": analyst,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--report", type=Path, help="report to render (default: newest)")
    parser.add_argument("--page", type=Path, default=PAGE, help="page carrying the template")
    parser.add_argument("--out", type=Path, help="write here instead of updating --page")
    parser.add_argument("--check", action="store_true", help="validate only, write nothing")
    args = parser.parse_args(argv)

    report = args.report or newest_report()
    if not report.exists():
        raise SystemExit(f"report not found: {report}")

    data = parse_report(report)
    links = sum(len(v) for v in data["filings"].values())
    print(
        f"{report.name}: {len(data['candidates'])} candidates, "
        f"{len(data['funnel'])} funnel stages, {len(data['signals'])} signals, "
        f"{len(data['filings'])} tickers / {links} filing links, "
        f"{len(data['analyst']['companies'])} analyst notes"
    )
    if not data["candidates"]:
        print("error: no candidate rows parsed - page left untouched", file=sys.stderr)
        return 1

    page = args.out or args.page
    html = args.page.read_text(encoding="utf-8")
    if not BLOCK.search(html):
        raise SystemExit(f'no <script id="report-data"> block in {args.page}')

    payload = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
    html = BLOCK.sub(lambda m: m.group(1) + payload + m.group(3), html, count=1)
    html = wire_loader(html)

    if args.check:
        print(f"check ok: {args.page} would carry {data['date']} ({len(payload):,} bytes)")
        return 0

    page.write_text(html, encoding="utf-8")
    print(f"wrote {page} with report {data['date']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
