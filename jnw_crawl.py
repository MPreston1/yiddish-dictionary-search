#!/usr/bin/env python3
"""
Standalone crawler for jiddischwoordenboek.nl (JNW).

Produces the same backup JSON that the Yiddish Dictionary Search app creates
in Settings > "Start Crawl" / "Download JSON", so the file can be loaded with
"Import Backup File..." in the app. Entries are parsed exactly like
parseJNWApiResponse() in jnw.js: term, toevoeg, kenmerk, meta (HTML),
translation, href, belongsTo, examples, seeAlso, altSpellings.

Python 3.8+, standard library only.

Examples
    python3 jnw_crawl.py                          # full crawl -> jnw_backup_<date>.json
    python3 jnw_crawl.py --out /home/pi/jnw.json
    python3 jnw_crawl.py --only א ב               # just these letters
    python3 jnw_crawl.py --resume --out jnw.json  # continue/refresh an existing file
    python3 jnw_crawl.py --log crawl.log          # also keep a timestamped log (appended to)

The output file is rewritten after every letter, so an interrupted run
keeps everything collected so far. Use --resume to add to it later; entries
that are crawled again replace the old copy of the same entry.
"""
import argparse
import atexit
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime

BASE_URL = "https://jiddischwoordenboek.nl"
SOURCE_NAME = "jiddischwoordenboek.nl (JNW)"

# Same letters as the app: base letters, then letters with a diacritic
# (written with combining marks: patah, qamats, dagesh, hiriq, sin dot, dagesh).
BASE_LETTERS = list("אבגדהוזחטיכלמנסעפצקרשת")
DIACRITIC_LETTERS = [
    "א\u05b7", "א\u05b8", "ו\u05bc", "י\u05b4", "פ\u05bc", "ש\u05c2", "ת\u05bc",
]
ALL_LETTERS = BASE_LETTERS + DIACRITIC_LETTERS

# JNW appears to refuse requests that identify themselves as scripts, so by default
# the crawler sends the same kind of headers a browser does (override with --user-agent).
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.0 Safari/605.1.15"
)

BIDI_MARKS = re.compile("[\u200e\u200f]")


_log_file = None


def log(msg):
    """Print to the screen and, if --log was given, append a timestamped copy to the log file."""
    print(msg, flush=True)
    if _log_file:
        stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        for line in str(msg).splitlines() or [""]:
            _log_file.write(f"{stamp} {line}\n")
        _log_file.flush()


def open_log(path):
    """Open the log file for appending (runs add to it, they don't overwrite it)."""
    global _log_file
    _log_file = open(path, "a", encoding="utf-8")
    atexit.register(_log_file.close)


# ── Parsing (mirrors jnw.js) ────────────────────────────────────────────────

def field_text(v):
    """A field that may be a string or a list of strings -> one string."""
    if isinstance(v, list):
        return " ".join(str(x) for x in v if x)
    if isinstance(v, str):
        return v.strip()
    return ""


def as_list(v):
    if isinstance(v, list):
        return v
    if isinstance(v, str):
        return [v]
    return []


def clean(x):
    return BIDI_MARKS.sub("", str(x)).strip()


def escape_html(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def format_markup(s):
    """[u]...[/u] -> <b><u>...</u></b>, everything else HTML-escaped."""
    html, is_open = "", False
    for part in re.split(r"(\[u\]|\[/u\])", s):
        if part == "[u]":
            html += "<b><u>"
            is_open = True
        elif part == "[/u]":
            html += "</u></b>"
            is_open = False
        else:
            html += escape_html(part)
    if is_open:
        html += "</u></b>"
    return html


def parse_xml(xml_str):
    if not xml_str or not isinstance(xml_str, str):
        return None
    try:
        return ET.fromstring(xml_str)
    except ET.ParseError:
        return None


def el_text(el, tag):
    found = el.find(".//" + tag)
    return "".join(found.itertext()).strip() if found is not None else ""


def extract_kenmerk(root):
    return el_text(root, "kenmerk") if root is not None else ""


def extract_examples(root):
    out = []
    if root is None:
        return out
    for el in root.iter("voorbeeldregel"):
        translation = el_text(el, "vert_zoek")
        if not translation:
            translation = re.sub(r"\[/?b\]", "", el_text(el, "vertaling").replace("[br]", " "))
        ex = {
            "phrase": el_text(el, "voorbeeld"),
            "pron": el_text(el, "uitspraak"),
            "translation": translation,
            "seeAlso": el_text(el, "doorverw"),
        }
        if ex["phrase"]:
            out.append(ex)
    return out


def extract_see_also(root):
    if root is None:
        return []
    items = ["".join(e.itertext()).strip() for e in root.findall(".//trefregel/doorverw")]
    return [x for x in items if x]


def parse_response(data):
    """Returns (entries, num_found, raw_count) or None if not JNW's shape."""
    if not isinstance(data, dict) or not isinstance(data.get("results"), list) or not data.get("summary"):
        return None
    try:
        num_found = int(data["summary"].get("numFound") or 0)
    except (TypeError, ValueError):
        num_found = 0

    entries = []
    for r in data["results"]:
        trefwoord = field_text(r.get("trefwoord")) or field_text(r.get("title"))
        if not trefwoord:
            continue
        naklik = field_text(r.get("trefwoord_naklik"))
        term = " ".join(x for x in (trefwoord, naklik) if x)

        toevoeg = ", ".join(r["toevoeg"]) if isinstance(r.get("toevoeg"), list) else ""

        belongs_to = [x for x in (clean(v) for v in as_list(r.get("hoort_bij_trefwoord"))) if x]

        root = parse_xml(r.get("xml"))
        kenmerk = extract_kenmerk(root)
        examples = extract_examples(root)

        see_also = as_list(r.get("doorverw"))
        if not see_also:
            see_also = extract_see_also(root)
        see_also = [x for x in (clean(v) for v in see_also) if x]

        alt_spellings = [x for x in (clean(v) for v in as_list(r.get("spel_afk"))) if x]

        uitspraak = r.get("uitspraak")
        uitspraak_naklik = r.get("uitspraak_naklik")
        uit_text = "; ".join(format_markup(x) for x in uitspraak) if isinstance(uitspraak, list) and uitspraak else ""
        nak_text = "; ".join(format_markup(x) for x in uitspraak_naklik) if isinstance(uitspraak_naklik, list) and uitspraak_naklik else ""
        meta = " ".join(x for x in (uit_text, nak_text) if x)

        vert = r.get("vert_zoek")
        translation = "; ".join(vert).replace("[br]", " ") if isinstance(vert, list) else ""

        url = r.get("url")
        if url:
            href = BASE_URL + "/api" + ("" if url.startswith("/") else "/") + url
        elif r.get("pid"):
            href = f"{BASE_URL}/api/docs/{r['pid']}"
        else:
            href = None

        entries.append({
            "term": term, "toevoeg": toevoeg, "kenmerk": kenmerk, "meta": meta,
            "translation": translation, "href": href, "belongsTo": belongs_to,
            "examples": examples, "seeAlso": see_also, "altSpellings": alt_spellings,
        })
    return entries, num_found, len(data["results"])


def entry_key(e):
    return e.get("href") or f"{e.get('term')}|{e.get('toevoeg')}|{e.get('translation')}"


# ── Fetching ────────────────────────────────────────────────────────────────

def api_url(base, query, start, rows):
    q = urllib.parse.quote(query, safe="")
    return f"{base}/api/search?q.all_zoek={q}&start={start}&rows={rows}"


def fetch_page(url, args):
    """GET and parse one page; retries with growing pauses. Raises on final failure."""
    last = None
    for attempt in range(args.retries):
        if attempt:
            time.sleep(max(args.delay, 1.0) * (2 ** attempt))
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": args.user_agent,
                "Accept": "application/json, text/plain, */*",
                "Accept-Language": "en-US,en;q=0.9",
                "Referer": BASE_URL + "/",
            })
            with urllib.request.urlopen(req, timeout=args.timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            parsed = parse_response(data)
            if parsed is None:
                raise ValueError("response is not JNW's JSON shape")
            return parsed
        except urllib.error.HTTPError as e:
            body = ""
            try:
                body = e.read().decode("utf-8", "replace")[:300].replace("\n", " ")
            except Exception:
                pass
            last = f"HTTP {e.code} {e.reason}"
            log(f"    attempt {attempt + 1}/{args.retries} failed: {last}")
            if body:
                log(f"    server said: {body}")
            # Client errors other than "too many requests" / "timeout" won't fix themselves.
            if 400 <= e.code < 500 and e.code not in (408, 429):
                break
        except (urllib.error.URLError, OSError, ValueError) as e:
            last = e
            log(f"    attempt {attempt + 1}/{args.retries} failed: {e}")
    raise RuntimeError(str(last))


def crawl_letter(letter, seen, args):
    query = letter + "*"
    start = got = new = 0
    num_found = None
    pages = 0
    while pages < 10000:
        url = api_url(args.base_url, query, start, args.rows)
        entries, num_found, raw_count = fetch_page(url, args)
        pages += 1
        added = 0
        for e in entries:
            k = entry_key(e)
            if k not in seen:
                added += 1
            seen[k] = e            # a re-crawled entry replaces the old copy
        got += raw_count
        new += added
        first = entries[0]["term"] if entries else "(none)"
        last = entries[-1]["term"] if entries else "(none)"
        log(f"  start={start} of {num_found}: {raw_count} results, {added} new "
            f'(first="{first}" last="{last}")')
        if raw_count == 0 or got >= num_found:
            break
        start += raw_count         # advance by what the server really returned
        time.sleep(args.delay)
    return got, new, num_found


# ── Output ──────────────────────────────────────────────────────────────────

def save(path, seen, crawled_date):
    payload = {
        "source_name": SOURCE_NAME,
        "crawled_date": crawled_date,
        "entry_count": len(seen),
        "entries": list(seen.values()),
    }
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def load_existing(path):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise ValueError(f"{path} does not look like a JNW backup (no 'entries' list)")
    return {entry_key(e): e for e in entries}


def main():
    ap = argparse.ArgumentParser(description="Crawl jiddischwoordenboek.nl into the app's backup JSON.")
    ap.add_argument("--out", help="output file (default: jnw_backup_<today>.json)")
    ap.add_argument("--only", nargs="+", metavar="LETTER",
                    help="crawl just these letters instead of all of them (e.g. --only א ב)")
    ap.add_argument("--resume", action="store_true",
                    help="start from the existing --out file instead of an empty collection")
    ap.add_argument("--log", metavar="FILE",
                    help="also write the progress log to FILE (appended to, with timestamps)")
    ap.add_argument("--rows", type=int, default=500, help="rows requested per page (default 500)")
    ap.add_argument("--delay", type=float, default=1.0, help="seconds between requests (default 1.0)")
    ap.add_argument("--retries", type=int, default=4, help="attempts per page (default 4)")
    ap.add_argument("--timeout", type=float, default=30.0, help="seconds per request (default 30)")
    ap.add_argument("--user-agent", default=DEFAULT_USER_AGENT,
                    help="User-Agent header to send (default: a Safari-style browser string)")
    ap.add_argument("--base-url", default=BASE_URL, help=argparse.SUPPRESS)
    args = ap.parse_args()

    if args.log:
        open_log(args.log)
        log(f"=== jnw_crawl.py started: {' '.join(sys.argv[1:])}")

    today = date.today().isoformat()
    out = args.out or f"jnw_backup_{today}.json"
    letters = args.only or ALL_LETTERS

    seen = {}
    if args.resume and os.path.exists(out):
        seen = load_existing(out)
        log(f"Resuming from {out}: {len(seen):,} entries already there.")

    failed = []
    try:
        for i, letter in enumerate(letters, 1):
            log(f'Letter {i}/{len(letters)} "{letter}*" ({len(seen):,} entries so far)')
            try:
                got, new, num_found = crawl_letter(letter, seen, args)
                log(f'"{letter}*": {got} raw results, {new} new (numFound={num_found})')
            except RuntimeError as e:
                log(f'⚠ "{letter}*" gave up: {e}')
                failed.append(letter)
            save(out, seen, today)
            time.sleep(args.delay)
    except KeyboardInterrupt:
        save(out, seen, today)
        log(f"\nInterrupted. Saved {len(seen):,} entries to {out}.")
        return 130

    save(out, seen, today)
    with_alt = sum(1 for e in seen.values() if e.get("altSpellings"))
    with_see = sum(1 for e in seen.values() if e.get("seeAlso"))
    log(f"Done: {len(seen):,} entries -> {out} "
        f"({with_alt:,} with alternate spellings, {with_see:,} with see-also)")
    if failed:
        log("Letters that failed (re-run with --resume --only ...): " + " ".join(failed))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
