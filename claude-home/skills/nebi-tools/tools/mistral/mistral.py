#!/usr/bin/env python3
"""Mistral API for what Claude cannot do itself or does expensively. Run with:
  ~/.agents/nebi/venv/bin/python mistral.py <subcommand> ...

Subcommands:
  chat "<prompt>" [--model small|large|ministral|codestral|<id>] [--system "<text>"]
                  [--file <txt> ...] [--json] [--max-tokens N] [--temperature T]
        Cheap chat and bulk text work. A prompt of "-" reads stdin. --file appends a text file
        to the prompt (repeatable). --json asks the model for a JSON object (JSON mode).
  ocr <file.pdf|image|URL> [--pages 0,2-5] [--upload] [--model <id>]
        Scanned PDFs and images to markdown, printed page by page. Pages count from 0.
        Local files go inline as a base64 data URL; files over 10 MB (or with --upload) go
        through /v1/files (purpose=ocr) and the upload is deleted afterwards. Limit: 50 MB and
        1,000 pages per document.
  transcribe <audio/video file|URL> [--language fr] [--diarize] [--timestamps segment]
                  [--context-bias "<term>" ...] [--model <id>]
        Speech to text (Voxtral). --diarize labels speakers and turns on segment timestamps.
  embed "<text>" ["<text>" ...] | --file <txt> [--lines] [--model text|code|<id>]
                  [--dimension N]
        Embedding vectors as JSON. --lines embeds each non-empty line of --file separately.
        --model code uses Codestral Embed (code search); --dimension applies to it only.
  fim --prompt "<code before>" [--suffix "<code after>"] [--prompt-file f] [--suffix-file f]
                  [--max-tokens N] [--model <id>]
        Codestral fill-in-the-middle: prints the code that goes between prompt and suffix.
  models
        Live model ids for this key, with aliases and deprecation dates. Check defaults here.

Every subcommand also takes:
  --out <dir>   save the full API response as JSON in <dir>
  --raw         print the full API response JSON instead of the text
chat, fim, ocr and transcribe print text; embed and models print JSON. Token, page and audio
usage of every call goes to stderr.

Environment:
  MISTRAL_API_KEY   read from the environment, else from ~/.agents/nebi/secrets/tools.env
  MISTRAL_BASE_URL  default https://api.mistral.ai (tests point it at a local mock)

Errors are one plain line on stderr, exit code 2:
  401  bad or expired key
  402  the monthly included API credit (Education plan, pay-as-you-go off) or a spending
       limit is used up; it resets on the 1st
  429  rate limit: retried up to 3 times with backoff, honouring Retry-After
The key is never printed, not in errors and not in tracebacks.
"""
import argparse
import base64
import json
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

# ---------- defaults ----------
# Read 2026-11-30 from the model pages under https://docs.mistral.ai/models/ (API names on each
# page) and the deprecation table on https://docs.mistral.ai/getting-started/models/models_overview/.
# Run `mistral.py models` to confirm a live id before changing one.
CHAT_MODEL = "mistral-small-latest"                 # Mistral Small 4 (mistral-small-2603)
CHAT_SHORTCUTS = {
    "small": "mistral-small-latest",                # Mistral Small 4
    "large": "mistral-large-latest",                # Mistral Large 4
    "ministral": "ministral-8b-latest",             # Ministral 3 8B (ministral-8b-2512)
    "codestral": "codestral-latest",                # Codestral 25.08
}
OCR_MODEL = "mistral-ocr-latest"                    # OCR 4.1 (mistral-ocr-4-1)
TRANSCRIBE_MODEL = "voxtral-mini-transcribe-3"  # Voxtral Mini Transcribe 3 (no -latest alias exists; checked live 2026-11-30); voxtral-mini-latest is deprecated
EMBED_MODEL = "mistral-embed"                       # Mistral Embed (mistral-embed-2312)
EMBED_SHORTCUTS = {"text": "mistral-embed", "code": "codestral-embed"}  # Codestral Embed (codestral-embed-2505)
FIM_MODEL = "codestral-latest"                      # Codestral 25.08 (codestral-2508)

BASE_URL = os.environ.get("MISTRAL_BASE_URL", "https://api.mistral.ai").rstrip("/")
API_HOST = urllib.parse.urlparse(BASE_URL).hostname
ENV_PATH = os.path.expanduser("~/.agents/nebi/secrets/tools.env")
OCR_INLINE_MAX = 10 * 1024 * 1024   # the docs give no data-URL size limit; bigger files go via /v1/files
OCR_MAX = 50 * 1024 * 1024
RETRIES = 3

_KEY = None


class _NoCrossHostRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse a redirect that would carry the Authorization header off API_HOST."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        host = urllib.parse.urlparse(newurl).hostname
        if host != API_HOST:
            raise urllib.error.URLError(f"refusing cross-host redirect to {host}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_OPENER = urllib.request.build_opener(_NoCrossHostRedirect)


def _scrub(text):
    text = str(text)
    return text.replace(_KEY, "***") if _KEY else text


def _die(msg, code=1):
    print(f"mistral.py: {_scrub(msg)}", file=sys.stderr)
    sys.exit(code)


def _load_api_key():
    global _KEY
    key = os.environ.get("MISTRAL_API_KEY", "").strip()
    if not key and os.path.exists(ENV_PATH):
        with open(ENV_PATH) as fh:
            for line in fh:
                if line.startswith("MISTRAL_API_KEY="):
                    key = line.split("=", 1)[1].strip().strip('"').strip("'")
                    break
    if not key:
        _die(f"no MISTRAL_API_KEY in the environment or {ENV_PATH}")
    _KEY = key
    return key


# ---------- http ----------

def _error_line(code, method, path, detail):
    if code == 401:
        return "HTTP 401: the Mistral API key is bad or expired (MISTRAL_API_KEY)"
    if code == 402:
        return ("HTTP 402: the monthly included API credit or a spending limit is used up; "
                "it resets on the 1st")
    if code == 429:
        return f"HTTP 429: rate limit on {method} {path}, still limited after {RETRIES} retries"
    return f"HTTP {code} on {method} {path}: {detail}"


def _retry_after(headers, attempt):
    raw = (headers.get("Retry-After") or "").strip() if headers else ""
    try:
        return max(0.0, float(raw))
    except ValueError:
        return float(2 ** attempt)


def _request(method, path, body=None, content_type="application/json"):
    """One API call with 429 retries. body is a dict (sent as JSON) or bytes."""
    headers = {
        "Authorization": f"Bearer {_load_api_key()}",
        "Accept": "application/json",
        "User-Agent": "nebi-tools-mistral/1.0",
    }
    data = None
    if body is not None:
        data = json.dumps(body).encode() if isinstance(body, dict) else body
        headers["Content-Type"] = content_type
    for attempt in range(RETRIES + 1):
        req = urllib.request.Request(BASE_URL + path, data=data, method=method, headers=headers)
        try:
            with _OPENER.open(req, timeout=600) as r:
                raw = r.read().decode() or "{}"
                return json.loads(raw)
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:800]
            if e.code == 429 and attempt < RETRIES:
                wait = _retry_after(e.headers, attempt)
                print(f"mistral.py: rate limited, retry {attempt + 1}/{RETRIES} in {wait:g}s", file=sys.stderr)
                time.sleep(wait)
                continue
            _die(_error_line(e.code, method, path, detail), code=2)
        except urllib.error.URLError as e:
            _die(f"network error on {method} {path}: {e.reason}", code=2)
        except json.JSONDecodeError:
            _die(f"non-JSON response on {method} {path}", code=2)


def _multipart(fields, files):
    """fields: list of (name, value); files: list of (name, filename, bytes). Returns (body, type)."""
    boundary = f"nebi-{uuid.uuid4().hex}"
    out = []
    for name, value in fields:
        out.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
        out.append(str(value).encode() + b"\r\n")
    for name, filename, blob in files:
        safe = filename.replace('"', "_").replace("\r", "_").replace("\n", "_")
        ctype = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        out.append((f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{safe}"\r\n'
                    f"Content-Type: {ctype}\r\n\r\n").encode())
        out.append(blob + b"\r\n")
    out.append(f"--{boundary}--\r\n".encode())
    return b"".join(out), f"multipart/form-data; boundary={boundary}"


# ---------- output ----------

def _usage(resp):
    usage = resp.get("usage") or resp.get("usage_info") if isinstance(resp, dict) else None
    if usage:
        print(f"mistral.py: usage {json.dumps(usage, separators=(',', ':'))}", file=sys.stderr)


def _emit(args, resp, name, text=None):
    """Save the raw response with --out, print usage to stderr, then the text (or the JSON)."""
    if args.out:
        os.makedirs(args.out, exist_ok=True)
        path = os.path.join(args.out, f"{time.strftime('%Y%m%d-%H%M%S')}-{name}.json")
        with open(path, "w") as fh:
            fh.write(json.dumps(resp, ensure_ascii=False, indent=1))
        print(f"mistral.py: saved {path}", file=sys.stderr)
    _usage(resp)
    if args.raw or text is None:
        print(json.dumps(resp, ensure_ascii=False, indent=1))
    else:
        print(text)


def _read_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError as e:
        _die(f"cannot read {path}: {e.strerror}")


def _read_bytes(path):
    try:
        with open(path, "rb") as fh:
            return fh.read()
    except OSError as e:
        _die(f"cannot read {path}: {e.strerror}")


def _is_url(value):
    return value.startswith(("http://", "https://"))


def _choice_text(resp):
    """The answer text. Reasoning models (Large 4) return content as a list of blocks; keep only
    the text blocks and drop the thinking ones."""
    try:
        content = resp["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError):
        return ""
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
    return content


# ---------- commands ----------

def cmd_chat(args):
    prompt = sys.stdin.read() if args.prompt == "-" else args.prompt
    for path in args.file or []:
        prompt += f"\n\n<file name=\"{os.path.basename(path)}\">\n{_read_text(path)}\n</file>"
    messages = []
    if args.system:
        messages.append({"role": "system", "content": args.system})
    messages.append({"role": "user", "content": prompt})
    body = {"model": CHAT_SHORTCUTS.get(args.model, args.model), "messages": messages}
    if args.json:
        body["response_format"] = {"type": "json_object"}
    if args.max_tokens:
        body["max_tokens"] = args.max_tokens
    if args.temperature is not None:
        body["temperature"] = args.temperature
    resp = _request("POST", "/v1/chat/completions", body)
    _emit(args, resp, "chat", _choice_text(resp))


def _upload(path, blob, purpose):
    body, ctype = _multipart([("purpose", purpose)], [("file", os.path.basename(path), blob)])
    resp = _request("POST", "/v1/files", body, ctype)
    if not resp.get("id"):
        _die("upload returned no file id", code=2)
    return resp["id"]


def cmd_ocr(args):
    src = args.source
    file_id = None
    if _is_url(src):
        kind = "image_url" if (mimetypes.guess_type(urllib.parse.urlparse(src).path)[0] or "").startswith("image/") else "document_url"
        document = {"type": kind, kind: src}
    else:
        blob = _read_bytes(src)
        if len(blob) > OCR_MAX:
            _die(f"{src} is {len(blob) / 1e6:.1f} MB; the OCR limit is 50 MB per document")
        mime = mimetypes.guess_type(src)[0] or "application/pdf"
        if args.upload or len(blob) > OCR_INLINE_MAX:
            file_id = _upload(src, blob, "ocr")
            document = {"type": "file", "file_id": file_id}
        else:
            url = f"data:{mime};base64,{base64.b64encode(blob).decode()}"
            document = ({"type": "image_url", "image_url": url} if mime.startswith("image/")
                        else {"type": "document_url", "document_url": url})
    body = {"model": args.model, "document": document}
    if args.pages:
        body["pages"] = args.pages
    try:
        resp = _request("POST", "/v1/ocr", body)
    finally:
        if file_id:
            _request("DELETE", f"/v1/files/{file_id}")
    parts = [f"<!-- page {p.get('index')} -->\n{p.get('markdown', '')}" for p in resp.get("pages", [])]
    _emit(args, resp, "ocr", "\n\n".join(parts))


def _clock(seconds):
    seconds = float(seconds or 0)
    return f"{int(seconds // 3600):02d}:{int(seconds % 3600 // 60):02d}:{seconds % 60:05.2f}"


def cmd_transcribe(args):
    fields = [("model", args.model)]
    files = []
    if _is_url(args.source):
        fields.append(("file_url", args.source))
    else:
        files.append(("file", os.path.basename(args.source), _read_bytes(args.source)))
    if args.language:
        fields.append(("language", args.language))
    timestamps = args.timestamps or ("segment" if args.diarize else None)
    if timestamps:
        fields.append(("timestamp_granularities", timestamps))
    if args.diarize:
        fields.append(("diarize", "true"))
    for term in args.context_bias or []:
        fields.append(("context_bias", term))
    body, ctype = _multipart(fields, files)
    resp = _request("POST", "/v1/audio/transcriptions", body, ctype)
    segments = resp.get("segments") or []
    if timestamps and segments:
        lines = []
        for s in segments:
            who = f" {s['speaker_id']}:" if s.get("speaker_id") is not None else ""
            lines.append(f"[{_clock(s.get('start'))} - {_clock(s.get('end'))}]{who} {(s.get('text') or '').strip()}")
        text = "\n".join(lines)
    else:
        text = resp.get("text", "")
    _emit(args, resp, "transcribe", text)


def cmd_embed(args):
    inputs = list(args.texts or [])
    if args.file:
        content = _read_text(args.file)
        inputs += [l for l in content.splitlines() if l.strip()] if args.lines else [content]
    if not inputs:
        _die("embed needs text or --file")
    model = EMBED_SHORTCUTS.get(args.model, args.model)
    body = {"model": model, "input": inputs[0] if len(inputs) == 1 else inputs}
    if args.dimension:
        body["output_dimension"] = args.dimension
    resp = _request("POST", "/v1/embeddings", body)
    _emit(args, resp, "embed")


def cmd_fim(args):
    prompt = _read_text(args.prompt_file) if args.prompt_file else args.prompt
    suffix = _read_text(args.suffix_file) if args.suffix_file else args.suffix
    if prompt is None:
        _die("fim needs --prompt or --prompt-file")
    body = {"model": args.model, "prompt": prompt}
    if suffix:
        body["suffix"] = suffix
    if args.max_tokens:
        body["max_tokens"] = args.max_tokens
    resp = _request("POST", "/v1/fim/completions", body)
    _emit(args, resp, "fim", _choice_text(resp))


def cmd_models(args):
    resp = _request("GET", "/v1/models")
    rows = []
    for m in sorted(resp.get("data", []), key=lambda m: m.get("id", "")):
        row = {"id": m.get("id")}
        if m.get("aliases"):
            row["aliases"] = m["aliases"]
        if m.get("deprecation"):
            row["deprecation"] = m["deprecation"]
        rows.append(row)
    if args.raw:
        _emit(args, resp, "models")
    else:
        _emit(args, resp, "models", json.dumps(rows, indent=1))


def main():
    p = argparse.ArgumentParser(
        prog="mistral.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="command", required=True)

    def add(name, **kw):
        s = sub.add_parser(name, **kw)
        s.add_argument("--out", help="save the full API response JSON in this folder")
        s.add_argument("--raw", action="store_true", help="print the full API response JSON")
        return s

    c = add("chat", help="chat completion (cheap model by default)")
    c.add_argument("prompt", help='the prompt, or "-" for stdin')
    c.add_argument("--model", default=CHAT_MODEL, help=f"small, large, ministral, codestral or an id (default {CHAT_MODEL})")
    c.add_argument("--system")
    c.add_argument("--file", action="append", help="text file appended to the prompt (repeatable)")
    c.add_argument("--json", action="store_true", help="JSON mode: the model answers with a JSON object")
    c.add_argument("--max-tokens", type=int)
    c.add_argument("--temperature", type=float)

    o = add("ocr", help="PDF or image to markdown")
    o.add_argument("source", help="local PDF/image or an https URL")
    o.add_argument("--pages", help="pages to read, from 0: '0,2-4'")
    o.add_argument("--upload", action="store_true", help="send through /v1/files instead of inline")
    o.add_argument("--model", default=OCR_MODEL)

    t = add("transcribe", help="audio or video to text (Voxtral)")
    t.add_argument("source", help="local audio/video file or an https URL")
    t.add_argument("--language", help="ISO 639-1 code such as en or fr; omit to auto-detect")
    t.add_argument("--diarize", action="store_true", help="label speakers (adds segment timestamps)")
    t.add_argument("--timestamps", choices=["segment"])
    t.add_argument("--context-bias", action="append", help="a term or context the audio contains (repeatable)")
    t.add_argument("--model", default=TRANSCRIBE_MODEL)

    e = add("embed", help="embedding vectors")
    e.add_argument("texts", nargs="*")
    e.add_argument("--file")
    e.add_argument("--lines", action="store_true", help="one input per non-empty line of --file")
    e.add_argument("--model", default="text", help="text, code or an id (default text = mistral-embed)")
    e.add_argument("--dimension", type=int, help="output dimension (Codestral Embed only)")

    f = add("fim", help="Codestral fill-in-the-middle")
    f.add_argument("--prompt")
    f.add_argument("--suffix")
    f.add_argument("--prompt-file")
    f.add_argument("--suffix-file")
    f.add_argument("--max-tokens", type=int)
    f.add_argument("--model", default=FIM_MODEL)

    add("models", help="live model ids")

    args = p.parse_args()
    {"chat": cmd_chat, "ocr": cmd_ocr, "transcribe": cmd_transcribe, "embed": cmd_embed,
     "fim": cmd_fim, "models": cmd_models}[args.command](args)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as e:  # one scrubbed line instead of a traceback that could hold the key
        _die(f"unexpected {type(e).__name__}: {e}")
