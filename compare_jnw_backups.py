#!/usr/bin/env python3
"""
Compare two JNW backup files (the JSON from the app's "Download JSON" or from
jnw_crawl.py) and report which dictionary entries are in one but not the other.

Entries are matched by identity: the entry's term|toevoeg|translation|meta.
The link cannot be used to match because that seems to change semi-frequently.
Fields that exist in only one file (e.g. altSpellings, added later) are ignored,
so newer fields do not show up as differences.

Usage
    python3 compare_backups.py OLD.json NEW.json
    python3 compare_backups.py OLD.json NEW.json --limit 200
    python3 compare_backups.py OLD.json NEW.json --missing-json missing.json
    python3 compare_backups.py OLD.json NEW.json --kind headword   # only list real headwords
    python3 compare_backups.py OLD.json NEW.json --no-content-match # key-only matching
    python3 compare_backups.py OLD.json NEW.json --find אַכטפֿוס      # show that word in both files

Python 3.8+, standard library only.
"""
import argparse
import json
import re
import sys
import unicodedata
from collections import Counter, defaultdict

# Fields compared for entries present in both files (only when both entries have the field).
COMPARE_FIELDS = ["term", "toevoeg", "translation", "meta", "kenmerk",
                  "belongsTo", "seeAlso", "examples"]

BIDI = re.compile("[\u200e\u200f]")
HEBREW_LETTER = re.compile("[\u05d0-\u05ea]")


def entry_key(e):
    return f"{e.get('term')}|{e.get('toevoeg')}|{e.get('translation')}|{e.get('meta')}"


def load(path, dups):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    entries = data.get("entries") if isinstance(data, dict) else data
    if not isinstance(entries, list):
        sys.exit(f"{path}: no 'entries' list found")
    by_key, dupes = {}, 0
    for e in entries:
        k = entry_key(e)
        if k in by_key:
            dupes += 1
            if dups:
                print(k)
        by_key[k] = e
    meta = {k: data.get(k) for k in ("crawled_date", "entry_count")} if isinstance(data, dict) else {}
    return by_key, len(entries), dupes, meta


def nfd(x):
    """Canonical Unicode form (so a precomposed letter equals letter + combining mark)."""
    return unicodedata.normalize("NFD", BIDI.sub("", x or "")).strip()


def strip_marks(x):
    """Letters only: canonical form with all vowel points / dagesh / rafe removed."""
    return "".join(ch for ch in nfd(x) if unicodedata.category(ch) != "Mn")


def signature(e):
    """Content identity: term, translation and the headword(s) it belongs to."""
    return (nfd(e.get("term")), nfd(e.get("translation")),
            tuple(nfd(b) for b in (e.get("belongsTo") or [])))


def loose_signature(e):
    """Same term and same owning headword(s), whatever the translation says."""
    return (nfd(e.get("term")), tuple(nfd(b) for b in (e.get("belongsTo") or [])))


def pair_up(missing, added, old, new, sig):
    """Match leftovers one-to-one by sig(). Returns (pairs, still_missing, still_added)."""
    pool = defaultdict(list)
    for k in added:
        pool[sig(new[k])].append(k)
        if new[k].get("term") == "אַכטפֿוס":
            print(f"NEW key: {sig(new[k])}")
    pairs, still_missing = [], []
    for k in missing:
        candidates = pool.get(sig(old[k]))
        if old[k].get("term") == "אַכטפֿוס":
            print(f"OLD key: {sig(old[k])}")
        if candidates:
            pairs.append((k, candidates.pop(0)))
        else:
            still_missing.append(k)
    used = {nk for _, nk in pairs}
    return pairs, still_missing, [k for k in added if k not in used]


def find_entries(text, entries):
    """Entries where `text` (ignoring vowel points) appears in term/belongsTo/seeAlso/altSpellings/translation."""
    needle = strip_marks(text)
    hits = []
    for e in entries.values():
        fields = {
            "term": e.get("term") or "",
            "belongsTo": " ".join(e.get("belongsTo") or []),
            "seeAlso": " ".join(e.get("seeAlso") or []),
            "altSpellings": " ".join(e.get("altSpellings") or []),
            "translation": e.get("translation") or "",
        }
        where = [name for name, val in fields.items() if needle in strip_marks(val)]
        if where:
            hits.append((e, where))
    return hits


def first_letter(e):
    m = HEBREW_LETTER.search(BIDI.sub("", e.get("term") or ""))
    return m.group(0) if m else "?"


def kind(e):
    return "phrase" if e.get("belongsTo") else "headword"


def describe(e):
    term = BIDI.sub("", e.get("term") or "").strip()
    trans = (e.get("translation") or "")[:60]
    return f"{term}   [{kind(e)}]   {trans}   {e.get('href') or ''}".rstrip()


def show(title, keys, entries, limit):
    print(f"\n{title}: {len(keys):,}")
    if not keys:
        return
    by_letter = Counter(first_letter(entries[k]) for k in keys)
    by_kind = Counter(kind(entries[k]) for k in keys)
    print("  by kind:   " + ", ".join(f"{n:,} {name}s" for name, n in by_kind.most_common()))
    print("  by letter: " + "  ".join(f"{l}:{n:,}" for l, n in sorted(by_letter.items())))
    shown = sorted(keys, key=lambda k: (first_letter(entries[k]), entries[k].get("term") or ""))[:limit]
    for k in shown:
        print("   ", describe(entries[k]))
    if len(keys) > limit:
        print(f"    ... and {len(keys) - limit:,} more (raise --limit, or use --missing-json)")


def main():
    ap = argparse.ArgumentParser(description="Compare two JNW backup files.")
    ap.add_argument("old", help="the earlier / larger backup")
    ap.add_argument("new", help="the backup to check")
    ap.add_argument("--limit", type=int, default=50, help="entries to list per section (default 50)")
    ap.add_argument("--kind", choices=["headword", "phrase"],
                    help="only list/save entries of this kind (a phrase is an entry that belongs to another headword)")
    ap.add_argument("--find", metavar="TEXT",
                    help="just show the entries containing TEXT in each file (vowel points ignored), then stop")
    ap.add_argument("--no-content-match", action="store_true",
                    help="do not try to re-pair leftover entries by content (term, translation, belongsTo)")
    ap.add_argument("--missing-json", metavar="FILE",
                    help="write the entries missing from NEW to FILE, in backup format")
    ap.add_argument("--print-dups", action="store_true",
                    help="print duplicates")
    args = ap.parse_args()

    old, old_n, old_dupes, old_meta = load(args.old, args.print_dups)
    new, new_n, new_dupes, new_meta = load(args.new, args.print_dups)
    if args.print_dups:
        return

    if args.find:
        for label, entries in (("OLD", old), ("NEW", new)):
            hits = find_entries(args.find, entries)
            print(f"\n{label}: {len(hits):,} entries mention {args.find!r}")
            for e, where in hits[:args.limit]:
                print(f"  {BIDI.sub('', e.get('term') or '')}   [{kind(e)}]   matched in: {', '.join(where)}")
                print(f"      link: {e.get('href')}")
                print(f"      toevoeg: {e.get('toevoeg')!r}   belongsTo: {e.get('belongsTo')}")
                print(f"      translation: {(e.get('translation') or '')[:100]!r}")
                print(f"      pronunciation: {e.get('meta')}")
        return

    print(f"OLD  {args.old}: {old_n:,} entries ({len(old):,} distinct)  saved {old_meta.get('crawled_date')}")
    print(f"NEW  {args.new}: {new_n:,} entries ({len(new):,} distinct)  saved {new_meta.get('crawled_date')}")
    if old_dupes or new_dupes:
        print(f"Repeated identities inside a file: OLD {old_dupes:,}, NEW {new_dupes:,}")

    missing = [k for k in old if k not in new]
    added = [k for k in new if k not in old]
    print(f"By key alone: {len(missing):,} missing from NEW, {len(added):,} only in NEW")
    if not args.no_content_match and missing and added:
        pairs, missing, added = pair_up(missing, added, old, new, signature)
        print(f"Same entry under a different key: {len(pairs):,} pairs matched by content "
              f"(term, translation, belongsTo; Unicode forms treated as equal).")
        for ok, nk in pairs[:5]:
            print(f"    {BIDI.sub('', old[ok].get('term') or '')}\n"
                  f"      old key: {ok}\n      new key: {nk}")
        pairs, missing, added = pair_up(missing, added, old, new, loose_signature)
        print(f"Same term and headword but different translation/other content: {len(pairs):,} pairs "
              f"(probably edited on JNW, not missing).")
        for ok, nk in pairs[:5]:
            print(f"    {BIDI.sub('', old[ok].get('term') or '')}\n"
                  f"      old: {(old[ok].get('translation') or '')[:80]!r}\n"
                  f"      new: {(new[nk].get('translation') or '')[:80]!r}")
    if args.kind:
        missing = [k for k in missing if kind(old[k]) == args.kind]
        added = [k for k in added if kind(new[k]) == args.kind]
        print(f"(showing {args.kind}s only)")
    show("Really missing from NEW", missing, old, args.limit)
    show("Really only in NEW", added, new, args.limit)

    changed = Counter()
    examples = {}
    for k in old.keys() & new.keys():
        a, b = old[k], new[k]
        for f in COMPARE_FIELDS:
            if f in a and f in b and a[f] != b[f]:
                changed[f] += 1
                examples.setdefault(f, (k, a[f], b[f]))
    print(f"\nIn both files: {len(old.keys() & new.keys()):,} entries")
    if changed:
        print("Entries whose content differs (fields present in both files):")
        for f, n in changed.most_common():
            k, a, b = examples[f]
            print(f"  {f}: {n:,}   e.g. {k}\n      old: {json.dumps(a, ensure_ascii=False)[:100]}"
                  f"\n      new: {json.dumps(b, ensure_ascii=False)[:100]}")
    else:
        print("No content differences in the fields present in both files.")

    if args.missing_json:
        payload = {"source_name": "entries missing from " + args.new,
                   "entry_count": len(missing), "entries": [old[k] for k in missing]}
        with open(args.missing_json, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        print(f"\nWrote {len(missing):,} missing entries to {args.missing_json}")


if __name__ == "__main__":
    main()
