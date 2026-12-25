import html
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, wait
from itertools import chain, zip_longest
from threading import Lock

import trafilatura
from lxml import etree

MAX_BYTES = 3_000_000
MAX_TEXT = 3_500
MAX_PAGES = 5
MAX_QUERY = 200
STEM = 5
TIMEOUT = 6
FEED_SECONDS = 8
SEARCH_SECONDS = 12
READ_SECONDS = 20
MAX_LOG_BYTES = 5_000_000
LOG = os.environ.get("LOG_FILE", "/log/web.jsonl")
LOG_LOCK = Lock()
HEADERS = {"User-Agent": "flicky-local-assistant/1.0"}
STUDIES = "https://www.ebi.ac.uk/europepmc/webservices/rest"
GENERIC = {"news", "latest", "today", "headlines", "world", "recent", "current", "people", "most", "prevalence", "compared", "comparison", "effect", "the", "and", "for", "about"}
FEEDS = [
    ("https://feeds.bbci.co.uk/news/world/rss.xml", ""),
    ("https://www.theguardian.com/world/rss", ""),
    ("https://www.aljazeera.com/xml/rss/all.xml", ""),
    ("https://feeds.npr.org/1004/rss.xml", ""),
    ("https://rss.dw.com/rdf/rss-en-world", ""),
    ("https://www.france24.com/en/rss", ""),
    ("https://www.rappler.com/feed/", "philippines filipino manila"),
]


def log(**entry):
    entry = {key: value[:500] if isinstance(value, str) else value for key, value in entry.items()}
    with LOG_LOCK:
        if os.path.exists(LOG) and os.path.getsize(LOG) > MAX_LOG_BYTES:
            os.replace(LOG, f"{LOG}.old")
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps({"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **entry}) + "\n")


def get(url):
    if urllib.parse.urlsplit(url).scheme not in ("http", "https"):
        raise ValueError("only http and https are allowed")
    return urllib.request.urlopen(urllib.request.Request(url, headers=HEADERS), timeout=TIMEOUT)


def api(url, **params):
    with get(f"{url}?{urllib.parse.urlencode(params)}") as response:
        return json.loads(response.read(MAX_BYTES))


def plain(text):
    return " ".join(re.sub(r"<[^>]+>", " ", html.unescape(text)).split())


def words_in(text):
    return {word[:STEM] for word in re.findall(r"\w+", text.lower())}


def subject(query):
    return {w[:STEM] for w in re.findall(r"\w+", query.lower()) if len(w) > 2 and w not in GENERIC}


def wikipedia(query):
    data = api("https://en.wikipedia.org/w/api.php", action="query", list="search", srsearch=query, srlimit=3, format="json")
    return ["https://en.wikipedia.org/wiki/" + urllib.parse.quote(r["title"].replace(" ", "_")) for r in data["query"]["search"]]


def studies(query):
    words = " AND ".join(f"(TITLE:{w}* OR ABSTRACT:{w}*)" for w in sorted(subject(query)))
    if not words:
        return []
    data = api(f"{STUDIES}/search", query=f"{words} AND SRC:MED AND HAS_ABSTRACT:y", format="json", pageSize=2, resultType="core")
    pages = []
    for study in data["resultList"]["result"]:
        record = f"{STUDIES}/article/MED/{urllib.parse.quote(str(study['id']), safe='')}?resultType=core&format=json"
        with get(record) as response:
            study = json.loads(response.read(MAX_BYTES))["result"]
        text = plain(study["abstractText"])
        log(action="open", url=record, characters=len(text))
        pages.append({
            "url": record,
            "title": f"{plain(study['title'])[:160]} (study summary, doi {study.get('doi', 'none')})",
            "date": study.get("firstPublicationDate", ""),
            "text": text[:MAX_TEXT],
        })
    return pages


def download_feed(feed):
    try:
        with get(feed[0]) as response:
            return response.read(MAX_BYTES)
    except Exception as error:
        log(action="feed", url=feed[0], error=str(error))
        return None


def headlines(url, about, body):
    try:
        root = etree.fromstring(body, etree.XMLParser(resolve_entities=False, no_network=True))
    except etree.XMLSyntaxError as error:
        log(action="feed", url=url, error=str(error))
        return None
    items = []
    for item in root.xpath('//*[local-name()="item"]'):
        field = lambda name: item.xpath(f'string(*[local-name()="{name}"])').strip()
        items.append((field("link"), words_in(f"{about} {field('title')} {field('description')}")))
    return items


def news(query):
    wanted = subject(query)
    bodies = finished(ThreadPoolExecutor(len(FEEDS)), [(download_feed, feed) for feed in FEEDS], FEED_SECONDS)
    feeds = [headlines(*feed, body) for feed, body in zip(FEEDS, bodies) if body]
    feeds = [items for items in feeds if items is not None]
    if not feeds:
        raise ValueError("no news feed answered")
    best = []
    for items in feeds:
        scored = [(len(wanted & words), link) for link, words in items if link and 2 * len(wanted & words) >= len(wanted)]
        if scored:
            best.append(max(scored, key=lambda pair: pair[0]))
    return [link for _, link in sorted(best, key=lambda pair: -pair[0])]


def ask(source, query):
    try:
        urls = source(query)
    except Exception as error:
        log(action="search", source=source.__name__, query=query, error=str(error)[:200])
        return None
    log(action="search", source=source.__name__, query=query, results=len(urls))
    return urls


def relevant(text, wanted):
    parts = [p for p in text.split("\n") if p.strip()]
    ranked = sorted(range(len(parts)), key=lambda i: (i != 0, -len(wanted & words_in(parts[i])), i))
    kept, used = [], 0
    for i in ranked:
        if used >= MAX_TEXT:
            break
        kept.append((i, parts[i][: MAX_TEXT - used]))
        used += len(kept[-1][1])
    return "\n".join(part for _, part in sorted(kept))


def download(url):
    started = time.monotonic()
    try:
        with get(url) as response:
            final_url, kind = response.geturl(), response.headers.get_content_type()
        if kind not in ("text/html", "application/xhtml+xml"):
            raise ValueError(f"not a web page: {kind}")
        page = subprocess.run(
            ["obscura", "fetch", "--quiet", "--obey-robots", "--timeout", "10", "--wait", "1", "--dump", "html", final_url],
            capture_output=True, timeout=13, check=True,
        )
    except subprocess.CalledProcessError as error:
        log(action="open", url=url, error=error.stderr.decode(errors="replace"))
        return None
    except Exception as error:
        log(action="open", url=url, error=str(error))
        return None
    return final_url, page.stdout[:MAX_BYTES].decode(errors="replace"), round(time.monotonic() - started, 1)


def readable(url, source, seconds, wanted):
    try:
        text = trafilatura.extract(source, include_comments=False) or ""
        if len(text) < 200:
            raise ValueError("no readable text")
        meta = trafilatura.extract_metadata(source)
    except Exception as error:
        log(action="open", url=url, error=str(error))
        return None
    log(action="open", url=url, characters=len(text), seconds=seconds)
    return {
        "url": url,
        "title": plain((meta and meta.title) or url)[:200],
        "date": (meta and meta.date) or "",
        "text": relevant(text, wanted),
    }


def finished(pool, jobs, seconds):
    futures = [pool.submit(*job) for job in jobs]
    wait(futures, timeout=seconds)
    results = []
    for (action, target, *_), future in zip(jobs, futures):
        error = future.exception() if future.done() else "took too long"
        if error:
            log(action=action.__name__, target=str(target), error=str(error))
        results.append(None if error else future.result())
    return results


def main():
    job = json.load(sys.stdin)
    query = str(job["query"])[:MAX_QUERY]
    wanted = subject(query) | subject(str(job["related"])[:MAX_QUERY])
    sources = (news, wikipedia) if job["kind"] == "news" else (wikipedia, studies, news)
    pool = ThreadPoolExecutor(MAX_PAGES + len(sources))
    found = finished(pool, [(ask, source, query) for source in sources], SEARCH_SECONDS)
    failed = [source.__name__ for source, results in zip(sources, found) if results is None]
    if job["kind"] == "news" and found[0]:
        picked = found[0]
    else:
        picked = [r for r in chain.from_iterable(zip_longest(*(results or [] for results in found))) if r]
    picked = picked[:MAX_PAGES]
    opened = finished(pool, [(download, url) for url in picked if isinstance(url, str)], READ_SECONDS)
    pages = [r for r in picked if isinstance(r, dict)] + [readable(*page, wanted) for page in opened if page]
    pages = [p for p in pages if p]
    json.dump({"pages": pages, "failed": failed, "unopened": len(picked) - len(pages)}, sys.stdout)
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
