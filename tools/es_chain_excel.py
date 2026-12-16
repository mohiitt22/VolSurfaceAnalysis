"""Read current values from the configured open Excel workbook."""

import csv
import io
import re
from datetime import datetime, timezone
from pathlib import Path

BUCKET_NAME = re.compile(r"(?<!\d)(\d+)\s*(?:DTE\b|D\s+Chain\b)|\bDTE\s*(\d+)(?!\d)", re.I)
EXCEL_ERRORS = {-2146826288, -2146826281, -2146826273, -2146826265, -2146826259, -2146826252, -2146826246, -2146826245}


def export_shared_strike_chain(values, header, bucket, stamp, title):
    match = re.search(
        r"ES option chain\s+(\S+)\s+\([^)]+\).*?futures\s+(\S+).*?forward\s+([\d,.]+).*?ATM IV\s+([\d.]+)%",
        title, re.I,
    )
    if not match:
        raise ValueError("Live contract, forward or ATM IV is unavailable.")
    option, futures, forward, atm = match.groups()
    headings = [str(value or "").strip().lower() for value in values[header]]
    strike_col = headings.index("strike")
    fields = {"bid": "bid", "ask": "ask", "bid_size": "bid size", "ask_size": "ask size", "theo": "theo",
              "iv": "iv", "delta": "delta", "gamma": "gamma", "vega": "vega", "theta": "theta"}
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(("scheduled_at", "option_contract", "futures_contract", "forward", "atm_iv",
                     "snapshot", "reference_kind", "strike", "option_type", "source_option_contract", *fields))
    count = 0
    for side, start, end in (("CALL", 0, strike_col), ("PUT", strike_col + 1, len(headings))):
        cols = {field: headings.index(label, start, end) for field, label in fields.items()}
        contract_col = headings.index(side.lower() + " contract")
        for row in values[header + 1:]:
            strike = row[strike_col]
            if not isinstance(strike, (float, int)) or strike <= 0:
                continue
            if not any(isinstance(row[cols[field]], (int, float)) for field in ("bid", "ask", "theo", "iv")):
                continue
            writer.writerow((stamp.strftime("%Y-%m-%dT%H:%M:%S"), f"{bucket} · {option}", futures,
                             forward.replace(",", ""), float(atm) / 100, 1, "forward", strike, side,
                             row[contract_col], *(row[cols[field]] for field in fields)))
            count += 1
    if not count:
        raise ValueError("No usable live quotes.")
    return output.getvalue()


def export_chain(values, bucket=None, stamp=None):
    """Convert the worksheet's displayed chain layout to the archive CSV layout."""
    values = [tuple(None if type(value) is int and value in EXCEL_ERRORS else value for value in row) for row in values]
    labels = {}
    header = None
    for index, row in enumerate(values[:60]):
        fields = [str(value or "").strip().lower() for value in row]
        if fields.count("strike") == 1 and fields.count("bid") >= 2 and "call contract" in fields and "put contract" in fields:
            title = next((value for previous in values[:index] for value in previous
                          if isinstance(value, str) and value.lower().startswith("es option chain")), "")
            return export_shared_strike_chain(values, index, bucket, stamp, title)
        for key in ("underlying future", "live last price"):
            if key in fields:
                column = fields.index(key)
                labels[key] = next((value for value in row[column + 1:] if value not in (None, "")), "")
        if fields.count("product") == 2 and fields.count("strike") >= 2 and fields.count("type") >= 2:
            header = index
            break
    if header is None or not labels.get("underlying future") or not labels.get("live last price"):
        raise ValueError("Expected the two-sided ES chain and futures labels in the first 60 rows.")
    start = fields.index("product")
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(("Underlying future", labels["underlying future"]))
    writer.writerow(("Live last price", labels["live last price"]))
    writer.writerows(row[start:] for row in values[header:] if any(value not in (None, "") for value in row[start:]))
    return output.getvalue()


def read_live(workbook_name, sheet_map):
    try:
        import pythoncom
        import win32com.client
    except ImportError as exc:
        raise RuntimeError("Start the local desk with a Python environment that has pywin32 installed.") from exc
    pythoncom.CoInitialize()
    try:
        try:
            excel = win32com.client.GetActiveObject("Excel.Application")
        except pythoncom.com_error as exc:
            raise RuntimeError("Open the configured workbook in desktop Excel and keep CME Direct connected.") from exc
        books = [book for book in excel.Workbooks if Path(book.Name).stem.casefold() == Path(workbook_name).stem.casefold()]
        if len(books) != 1:
            raise RuntimeError(f"Expected one open workbook named {workbook_name}.")
        sheets = {sheet.Name: sheet for sheet in books[0].Worksheets}
        candidates = {}
        for name in sheets:
            match = BUCKET_NAME.search(name)
            if match:
                bucket = next(group for group in match.groups() if group) + "DTE"
                candidates.setdefault(bucket, []).append(name)
        if sheet_map:
            candidates = {bucket: [name] for bucket, name in sheet_map.items()}
        stamp = datetime.now(timezone.utc)
        files, notes = [], []
        for bucket, names in candidates.items():
            for name in names:
                try:
                    values = sheets[name].Range("A1:AZ512").Value2
                    payload = export_chain(values, bucket, stamp)
                except (KeyError, ValueError, pythoncom.com_error) as exc:
                    notes.append(f"{name}: {exc}")
                    continue
                files.append({"name": f"{bucket}/{stamp:%Y-%m-%d}/{stamp:%Y-%m-%d %H-%M-%S}.csv", "text": payload})
                break
        if not files:
            raise RuntimeError("No supported DTE chain sheets found. Excel sheets: " + ", ".join(sheets) +
                               (". " + " ".join(notes) if notes else ""))
        return {"workbook": books[0].Name, "readAt": stamp.isoformat(), "files": files, "notes": notes}
    finally:
        pythoncom.CoUninitialize()
