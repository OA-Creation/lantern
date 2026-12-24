#!/usr/bin/env python3
"""Score double-click card answers. Usage: python3 -I score.py requests.json answers.jsonl

Prints one line per card (a split card's requests are joined), then averages by size.
  complete  every asked part came back with something readable in it
            (a part left out on purpose counts as "omitted", not as broken)
  valid     the raw answer is one JSON object without mending
  right     the first part gives the sense the word has in this sentence (keyword check, words only)
Reads parts the way the app does: each part's JSON on its own, so one broken part costs that part.
"""
import json, re, statistics as st, sys

RIGHT = {
    "t0": r"屈尊|纡尊|俯就|居高临下|高位|身份高|恩赐|和蔼|condescen|patroni",
    "t2": r"忍受|容忍|忍耐|tolerat|bear|endure",
    "t3": r"打算|意图|用意|图谋|目的|计划|企图|居心|intention|purpose|plan",
}


def blank(v):
    if v is None: return True
    if isinstance(v, str): return not v.strip()
    if isinstance(v, list): return all(map(blank, v))
    if isinstance(v, dict): return all(map(blank, v.values()))
    return False


def parts(raw):
    """(parts read, name of the first part that would not parse, closed)"""
    m = re.search(r'"modules"\s*:\s*\{', raw)
    if not m: return {}, "no modules object", False
    at, got, bad = m.end(), {}, None
    key = re.compile(r'[\s,]*("(?:[^"\\]|\\.)*")\s*:\s*')
    dec = json.JSONDecoder(strict=False)
    while True:
        k = key.match(raw, at)
        if not k:
            closed = bool(re.compile(r"[\s,]*\}").match(raw, at))
            return got, bad or (None if closed else "stopped after " + (list(got) or ["start"])[-1]), closed
        name = json.loads(k.group(1))
        try:
            got[name], at = dec.raw_decode(raw, k.end())
        except ValueError as e:
            bad = bad or f"{name}: {e.msg} … {raw[max(0, e.pos - 25):e.pos + 25]!r}"
            nxt = re.compile(r'\}\s*,\s*(?="[a-z_]+"\s*:\s*\{)').search(raw, k.end())
            if not nxt: return got, bad, False
            at = nxt.end()


def num(x): return f"{x:.0f}" if isinstance(x, (int, float)) else "-"


def main():
    reqs = {r["id"]: r for r in json.load(open(sys.argv[1], encoding="utf8"))}
    rows = {}
    for line in open(sys.argv[2], encoding="utf8"):
        if line.strip():
            x = json.loads(line)
            if x.get("id") in reqs: rows[x["id"]] = x
    cards = {}
    for i in reqs: cards.setdefault(i.rsplit("-", 1)[0], []).append(i)
    sums, broken = {}, []
    print("card | parts read | valid | right | explanation chars | out tokens | in tokens | first text ms | done ms | lost, omitted")
    for card, ids in sorted(cards.items()):
        if any(i not in rows for i in ids):
            print(card, "| not answered:", [i for i in ids if i not in rows]); continue
        read, asked, valid, lost, omitted, expl, meaning = 0, 0, True, [], [], 0, ""
        tin = tout = 0; first, total = [], []
        for i in ids:
            x, r = rows[i], reqs[i]; raw = x.get("text") or ""
            got, bad, closed = parts(raw)
            try: json.loads(re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", raw))
            except ValueError: valid = False
            for a in r["asked"]:
                asked += 1
                if a in got and not blank(got[a]): read += 1
                elif bad is None: omitted.append(a)
                else: lost.append(a)
            if bad: broken.append(f"{i}: {bad} (finish: {x.get('finish_reason')})")
            c = got.get("context_meaning")
            if c: expl, meaning = len(json.dumps(c, ensure_ascii=False)), json.dumps(c, ensure_ascii=False)
            u = x.get("usage") or {}
            tin += u.get("input_tokens", u.get("prompt_tokens", 0)) or 0
            tout += u.get("output_tokens", u.get("completion_tokens", 0)) or 0
            if x.get("first_token_ms") is not None: first.append(x["first_token_ms"])
            if x.get("total_ms") is not None: total.append(x["total_ms"])
        rule = RIGHT.get(card.split("-")[0])
        right = None if not rule else bool(re.search(rule, meaning, re.I))
        f, d = (min(first) if first else None), (max(total) if total else None)
        print(card, f"| {read}/{asked} |", "yes" if valid else "NO", "|", {None: "-", True: "yes", False: "NO"}[right],
              f"| {expl} | {tout} | {tin} | {num(f)} | {num(d)} |", ",".join(lost) or "-", "/", ",".join(omitted) or "-")
        if rule: sums.setdefault(card.split("-", 1)[1], []).append((read / asked, expl, tout, tin, f or 0, d or 0, len(lost)))
    print("\nword cards, average by size: parts read %, explanation chars, out, in, first ms, done ms, cards with a lost part")
    for size, v in sorted(sums.items(), key=lambda kv: (int(re.search(r"n(\d+)", kv[0])[1]), kv[0])):
        a = [st.mean(c) for c in zip(*v)]
        print(size, f"({len(v)} cards) | {a[0]*100:.0f}% | {a[1]:.0f} | {a[2]:.0f} | {a[3]:.0f} | {a[4]:.0f} | {a[5]:.0f} | {sum(x[6] > 0 for x in v)}")
    print("\nwhat broke:", *(broken[:3] or ["nothing"]), sep="\n  ")


main()
