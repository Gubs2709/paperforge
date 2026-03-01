"""
PaperForge Backend — Flask server
Provides:
  - Static frontend serving
  - POST /api/upload        — parse .ipynb, return structured blocks JSON
  - POST /api/export/pdf    — accept rendered HTML, return PDF via Playwright
  - POST /api/export/latex  — accept block data, return .tex file
  - POST /api/compile-latex — accept .tex content, compile with pdflatex, return PDF
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
import base64
import functools
import threading
from pathlib import Path

from flask import Flask, jsonify, request, send_file, send_from_directory, Response
from flask_cors import CORS

# ---------------------------------------------------------------------------
# App setup
# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
app = Flask(__name__, static_folder=str(BASE_DIR), static_url_path="")
CORS(app)

# Upload size limit: 64 MB (covers large notebooks with many embedded figures)
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024 * 1024


@app.errorhandler(413)
def too_large(e):
    return jsonify(error="File too large — maximum upload size is 64 MB"), 413


UPLOAD_DIR = BASE_DIR / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)

# ---------------------------------------------------------------------------
# Static frontend
# ---------------------------------------------------------------------------


@app.route("/")
def index():
    return send_from_directory(str(BASE_DIR), "index.html")


# ---------------------------------------------------------------------------
# Diagnostic endpoint — visit /api/diagnose in browser to check LaTeX setup
# ---------------------------------------------------------------------------
@app.route("/api/diagnose")
def diagnose():
    """Quick self-test: check pdflatex path and compile a trivial document."""
    pdflatex = _find_pdflatex()
    if not pdflatex:
        return jsonify(ok=False, error="pdflatex not found", pdflatex=None)

    minimal = r"""\documentclass[conference]{IEEEtran}
\usepackage{times}
\usepackage{listings}
\usepackage{xcolor}
\definecolor{codebg}{RGB}{245,245,245}
\lstset{language=Python,basicstyle=\ttfamily\footnotesize,backgroundcolor=\color{codebg}}
\title{Diagnostic}\author{Test}\begin{document}\maketitle Hello.\end{document}"""

    tmp = Path(tempfile.mkdtemp(prefix="pf_diag_"))
    (tmp / "paper.tex").write_text(minimal, encoding="utf-8")
    env = os.environ.copy()
    miktex_bin = str(Path(pdflatex).parent)
    if miktex_bin not in env.get("PATH", ""):
        env["PATH"] = miktex_bin + os.pathsep + env.get("PATH", "")
    try:
        r = subprocess.run(
            [pdflatex, "-interaction=nonstopmode", "paper.tex"],
            cwd=str(tmp),
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
        pdf = tmp / "paper.pdf"
        if pdf.exists():
            return jsonify(ok=True, pdflatex=pdflatex, pdf_bytes=pdf.stat().st_size)
        # Extract error lines
        log_path = tmp / "paper.log"
        log = (
            log_path.read_text(encoding="utf-8", errors="replace")
            if log_path.exists()
            else r.stdout
        )
        errors = [l for l in log.splitlines() if l.startswith("!")]
        return jsonify(
            ok=False, pdflatex=pdflatex, errors=errors[:10], log_tail=log[-1500:]
        )
    except Exception as e:
        return jsonify(ok=False, pdflatex=pdflatex, error=str(e))


# ---------------------------------------------------------------------------
# 1. Upload & parse notebook
# ---------------------------------------------------------------------------


@app.route("/api/upload", methods=["POST"])
def upload_notebook():
    """Accept an .ipynb file, parse it, return structured blocks + metadata."""
    file = request.files.get("notebook")
    if file is None:
        return jsonify(error="No file uploaded"), 400

    try:
        raw = file.read().decode("utf-8")
        notebook = json.loads(raw)
    except Exception:
        return jsonify(error="Invalid notebook JSON"), 400

    default_title = Path(file.filename or "notebook").stem
    default_title = re.sub(r"[_-]+", " ", default_title).title()

    cells = notebook.get("cells", [])
    blocks = []
    for idx, cell in enumerate(cells):
        blocks.extend(_cell_to_blocks(cell, idx))

    return jsonify(
        meta=dict(title=default_title, authors="", affiliation="", abstract=""),
        blocks=blocks,
    )


def _cell_to_blocks(cell, idx):
    """Convert a single notebook cell into one or more PaperForge blocks."""
    source = _norm_source(cell.get("source", ""))
    cell_type = cell.get("cell_type", "")

    if cell_type == "markdown":
        heading = re.search(r"^#+\s+(.+)$", source, re.MULTILINE)
        return [
            dict(
                id=str(uuid.uuid4()),
                title=(
                    heading.group(1).strip()
                    if heading
                    else f"Markdown Section {idx + 1}"
                ),
                type="text",
                content=source,
            )
        ]

    if cell_type == "code":
        blks = [
            dict(
                id=str(uuid.uuid4()),
                title=f"Code Cell {idx + 1}",
                type="code",
                content=source,
            )
        ]
        for oi, output in enumerate(cell.get("outputs", [])):
            img = (output.get("data") or {}).get("image/png")
            if img:
                blks.append(
                    dict(
                        id=str(uuid.uuid4()),
                        title=f"Figure {idx + 1}.{oi + 1}",
                        type="figure",
                        content="",
                        imageData=_norm_source(img),
                        caption=f"Generated from output of code cell {idx + 1}",
                        fixedPlacement=True,
                    )
                )
                continue

            txt = _norm_output_text(output)
            if txt:
                blks.append(
                    dict(
                        id=str(uuid.uuid4()),
                        title=f"Output {idx + 1}.{oi + 1}",
                        type="code",
                        content=txt,
                    )
                )
        return blks

    return []


def _norm_source(src):
    if isinstance(src, list):
        return "".join(src)
    return str(src or "")


def _norm_output_text(output):
    if not output:
        return ""
    text = output.get("text")
    if isinstance(text, list):
        return "".join(text)
    if isinstance(text, str):
        return text
    plain = (output.get("data") or {}).get("text/plain")
    if isinstance(plain, list):
        return "".join(plain)
    if isinstance(plain, str):
        return plain
    return ""


# ---------------------------------------------------------------------------
# 2. Export PDF  (HTML → PDF via Playwright)
# ---------------------------------------------------------------------------


@app.route("/api/export/pdf", methods=["POST"])
def export_pdf():
    """Accept full rendered HTML, produce PDF via headless Chromium (Playwright)."""
    data = request.get_json(silent=True)
    if not data or "html" not in data:
        return jsonify(error="No HTML content provided"), 400

    html_content = data["html"]
    title = data.get("title", "paperforge_paper")

    tmp = Path(tempfile.mkdtemp(prefix="pf_"))
    html_path = tmp / "paper.html"
    pdf_path = tmp / "paper.pdf"

    try:
        html_path.write_text(html_content, encoding="utf-8")

        # Try Playwright (Python) first
        python = _find_python()
        script = f"""
import asyncio
from playwright.async_api import async_playwright

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        page = await browser.new_page()
        await page.goto("file:///{html_path.as_posix()}", wait_until="networkidle")
        await page.pdf(
            path=r"{pdf_path}",
            format="A4",
            margin={{"top": "20mm", "bottom": "20mm", "left": "20mm", "right": "20mm"}},
            print_background=True,
            display_header_footer=True,
            header_template="<span></span>",
            footer_template='<div style="font-size:9px;width:100%;text-align:center;"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
        )
        await browser.close()

asyncio.run(main())
"""
        script_path = tmp / "render.py"
        script_path.write_text(script, encoding="utf-8")

        result = subprocess.run(
            [python, str(script_path)],
            capture_output=True,
            text=True,
            timeout=120,
        )

        if result.returncode != 0:
            # Fallback: try headless Edge / Chrome via subprocess
            pdf_path2 = _fallback_browser_pdf(html_path, tmp)
            if pdf_path2 and pdf_path2.exists():
                pdf_path = pdf_path2
            else:
                return (
                    jsonify(
                        error="PDF rendering failed",
                        detail=result.stderr[:2000],
                    ),
                    500,
                )

        if not pdf_path.exists():
            return jsonify(error="PDF file was not created"), 500

        return send_file(
            str(pdf_path),
            mimetype="application/pdf",
            as_attachment=True,
            download_name=f"{_safe_name(title)}.pdf",
        )
    except subprocess.TimeoutExpired:
        return jsonify(error="PDF rendering timed out (120 s)"), 504
    except Exception as exc:
        return jsonify(error=str(exc)), 500
    finally:
        # Cleanup is deferred or left to OS temp cleanup
        pass


def _fallback_browser_pdf(html_path: Path, tmp: Path) -> Path | None:
    """Try headless Edge or Chrome for PDF printing."""
    pdf_out = tmp / "paper_fallback.pdf"
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    browser = next((c for c in candidates if os.path.isfile(c)), None)
    if browser is None:
        return None

    subprocess.run(
        [
            browser,
            "--headless",
            "--disable-gpu",
            f"--print-to-pdf={pdf_out}",
            "--no-pdf-header-footer",
            str(html_path),
        ],
        capture_output=True,
        timeout=60,
    )
    return pdf_out if pdf_out.exists() else None


# ---------------------------------------------------------------------------
# 3. Export LaTeX
# ---------------------------------------------------------------------------


@app.route("/api/export/latex", methods=["POST"])
def export_latex():
    """Accept blocks + meta, return .tex file."""
    data = request.get_json(silent=True)
    if not data:
        return jsonify(error="No data provided"), 400

    meta = data.get("meta", {})
    blocks = data.get("blocks", [])
    style = data.get("style", {})
    columns = int(style.get("columns", 2))

    tex = _build_latex(meta, blocks, columns=columns)
    title = meta.get("title", "paperforge_paper")

    tmp = Path(tempfile.mkdtemp(prefix="pf_"))
    tex_path = tmp / f"{_safe_name(title)}.tex"
    tex_path.write_text(tex, encoding="utf-8")

    return send_file(
        str(tex_path),
        mimetype="application/x-latex",
        as_attachment=True,
        download_name=f"{_safe_name(title)}.tex",
    )


# ---------------------------------------------------------------------------
# 4. Compile LaTeX → PDF
# ---------------------------------------------------------------------------


@app.route("/api/compile-latex", methods=["POST"])
def compile_latex():
    """Accept .tex content, compile with pdflatex (IEEEtran pipeline), return PDF."""
    data = request.get_json(silent=True)
    if not data or "tex" not in data:
        return jsonify(error="No .tex content provided"), 400

    # Check pdflatex availability — including MiKTeX user install path
    pdflatex = _find_pdflatex()
    if pdflatex is None:
        return (
            jsonify(
                error="pdflatex not found on this system. Install MiKTeX or TeX Live to enable LaTeX compilation."
            ),
            501,
        )

    bibtex = shutil.which("bibtex")
    if bibtex is None:
        # Try alongside pdflatex
        pdflatex_dir = Path(pdflatex).parent
        bibtex_candidate = pdflatex_dir / "bibtex.exe"
        if bibtex_candidate.exists():
            bibtex = str(bibtex_candidate)

    tex_content = data["tex"]
    title = data.get("title", "paperforge_paper")

    tmp = Path(tempfile.mkdtemp(prefix="pf_"))
    tex_path = tmp / "paper.tex"
    pdf_path = tmp / "paper.pdf"
    tex_path.write_text(tex_content, encoding="utf-8")

    try:
        # Decode and save any figure images from base64
        figures = data.get("figures", {})
        for fname, b64 in figures.items():
            fig_path = tmp / fname
            fig_path.write_bytes(base64.b64decode(b64))

        # IEEE compilation pipeline: pdflatex → bibtex → pdflatex → pdflatex

        env = os.environ.copy()
        # Add MiKTeX bin to PATH if not already there
        miktex_bin = str(Path(pdflatex).parent)
        if miktex_bin not in env.get("PATH", ""):
            env["PATH"] = miktex_bin + os.pathsep + env.get("PATH", "")

        pdflatex_cmd = [
            pdflatex,
            "-interaction=nonstopmode",
            "-halt-on-error",
            "paper.tex",
        ]

        # ── Smart pass count — skip unnecessary pdflatex runs ──────────────
        # Pass 1 always runs. Extra passes only when document has cross-refs or
        # citations that need resolving. This cuts compile time by ~50-65%.
        has_citations = bool(re.search(r"\\cite\{", tex_content))
        has_refs = bool(re.search(r"\\(ref|label|eqref)\{", tex_content))
        needs_extra_passes = has_citations or has_refs

        # Pass 1: pdflatex
        result = subprocess.run(
            pdflatex_cmd,
            cwd=str(tmp),
            capture_output=True,
            text=True,
            timeout=120,
            env=env,
        )

        # Pass 2: bibtex (only if citations exist and bibtex is available)
        aux_path = tmp / "paper.aux"
        if has_citations and bibtex and aux_path.exists():
            subprocess.run(
                [bibtex, "paper"],
                cwd=str(tmp),
                capture_output=True,
                text=True,
                timeout=60,
                env=env,
            )

        # Pass 3: pdflatex — only needed when resolving refs/citations
        if needs_extra_passes:
            result = subprocess.run(
                pdflatex_cmd,
                cwd=str(tmp),
                capture_output=True,
                text=True,
                timeout=120,
                env=env,
            )

        # Pass 4: final stabilization — only needed with citations
        if has_citations:
            result = subprocess.run(
                pdflatex_cmd,
                cwd=str(tmp),
                capture_output=True,
                text=True,
                timeout=120,
                env=env,
            )

        if not pdf_path.exists():
            log_path = tmp / "paper.log"
            log_tail = ""
            if log_path.exists():
                full_log = log_path.read_text(encoding="utf-8", errors="replace")
                # Extract just the error lines for a readable summary
                error_lines = [l for l in full_log.splitlines() if l.startswith("!")]
                log_tail = (
                    "\n".join(error_lines[:10]) if error_lines else full_log[-2000:]
                )
            return (
                jsonify(
                    error="LaTeX compilation failed",
                    log=log_tail,
                    stdout=result.stdout[-1000:],
                ),
                500,
            )

        # Read PDF bytes, schedule temp dir cleanup, return as response
        pdf_bytes = pdf_path.read_bytes()
        threading.Timer(
            5.0, lambda: shutil.rmtree(str(tmp), ignore_errors=True)
        ).start()

        return Response(
            pdf_bytes,
            mimetype="application/pdf",
            headers={
                "Content-Disposition": f'attachment; filename="{_safe_name(title)}.pdf"'
            },
        )
    except subprocess.TimeoutExpired:
        return jsonify(error="LaTeX compilation timed out (120 s)"), 504
    except Exception as exc:
        return jsonify(error=str(exc)), 500


# ---------------------------------------------------------------------------
# 5. Convert notebook to HTML via nbconvert (for richer PDF rendering)
# ---------------------------------------------------------------------------


@app.route("/api/nbconvert-html", methods=["POST"])
def nbconvert_html():
    """Accept .ipynb upload, return nbconvert HTML for styled rendering."""
    file = request.files.get("notebook")
    if file is None:
        return jsonify(error="No file uploaded"), 400

    tmp = Path(tempfile.mkdtemp(prefix="pf_"))
    nb_path = tmp / "notebook.ipynb"
    nb_path.write_bytes(file.read())

    python = _find_python()
    try:
        result = subprocess.run(
            [
                python,
                "-m",
                "jupyter",
                "nbconvert",
                "--to",
                "html",
                "--no-input",
                str(nb_path),
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
    except subprocess.TimeoutExpired:
        return jsonify(error="nbconvert timed out"), 504

    html_path = tmp / "notebook.html"
    if not html_path.exists():
        return jsonify(error="nbconvert failed", detail=result.stderr[:2000]), 500

    html_content = html_path.read_text(encoding="utf-8", errors="replace")
    return jsonify(html=html_content)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _find_python():
    """Find the best Python executable (prefer venv)."""
    venv = Path(r"F:\Machine_Learning\.venv\Scripts\python.exe")
    if venv.exists():
        return str(venv)
    return sys.executable


def _find_pdflatex():
    """Find pdflatex executable — cached so disk lookup only runs once per process."""
    return _find_pdflatex_uncached()


@functools.lru_cache(maxsize=1)
def _find_pdflatex_uncached():
    """Actual lookup — result is cached after the first call."""
    found = shutil.which("pdflatex")
    if found:
        return found
    # Common MiKTeX user-install paths on Windows
    candidates = [
        Path.home()
        / "AppData"
        / "Local"
        / "Programs"
        / "MiKTeX"
        / "miktex"
        / "bin"
        / "x64"
        / "pdflatex.exe",
        Path(r"C:\Program Files\MiKTeX\miktex\bin\x64\pdflatex.exe"),
        Path(r"C:\Program Files (x86)\MiKTeX\miktex\bin\x64\pdflatex.exe"),
    ]
    for c in candidates:
        if c.exists():
            return str(c)
    return None


def _safe_name(value):
    name = re.sub(r"\s+", "_", str(value).strip().lower())
    name = re.sub(r"[^a-z0-9_-]", "", name)
    return name or "file"


# ---------------------------------------------------------------------------
# Layout Preprocessing Engine
# Classifies blocks, predicts rendered heights, assigns smart float/break hints
# ---------------------------------------------------------------------------

# Height constants (column-lines at IEEEtran conference 10pt)
_TEXT_LINE_H = 1.35  # rendered lines per source text line
_CODE_LINE_H = 1.10  # rendered lines per code line
_TABLE_ROW_H = 1.45  # rendered lines per table row
_FIG_DEF_H = 16.0  # fallback figure height (no image data)
_SEC_HEAD_H = 2.8  # section heading height
_LISTING_OH = 4.5  # lstlisting caption + frame overhead
_FLOAT_OH = 4.0  # float environment overhead
_EQ_OH = 2.0  # equation environment overhead
_COL_LINE_IN = 0.167  # inches per column-line (~12pt baseline at IEEEtran 10pt)
_MIN_FIG_IN_2 = 1.5  # minimum usable figure height in 2-column mode (inches)
_MIN_FIG_IN_1 = 2.5  # minimum usable figure height in 1-column mode (inches)
_COL_CAP_2 = 52.0  # usable column-lines in 2-column IEEEtran
_COL_CAP_1 = 112.0  # usable column-lines in 1-column IEEEtran
_HEADER_CONS = 12.0  # col-lines consumed by title/abstract/keywords area

_INTRO_KW = {
    "intro",
    "introduction",
    "background",
    "overview",
    "motivation",
    "related work",
}
_METHOD_KW = {
    "method",
    "approach",
    "algorithm",
    "model",
    "architecture",
    "implementation",
    "training",
    "procedure",
    "framework",
    "design",
    "proposed",
}
_RESULT_KW = {
    "result",
    "evaluation",
    "experiment",
    "accuracy",
    "loss",
    "score",
    "metric",
    "performance",
    "comparison",
    "ablation",
    "analysis",
    "discussion",
    "conclusion",
}
_VISUAL_KW = {
    "figure",
    "plot",
    "graph",
    "chart",
    "image",
    "visualization",
    "diagram",
    "heatmap",
}


def _classify_block(block):
    """Classify a block into a semantic role: INTRO | METHOD | RESULT | VISUAL | SUPPORT."""
    btype = block.get("type", "text")
    if btype == "figure":
        return "VISUAL"
    if btype == "references":
        return "SUPPORT"
    if btype == "heading":
        return "SUPPORT"
    if btype == "equation":
        return "METHOD"
    if btype == "code":
        return "METHOD"
    if btype == "table":
        return "RESULT"
    combined = (
        (block.get("title") or "").lower()
        + " "
        + (block.get("content") or "").lower()[:200]
    )
    for kw in _RESULT_KW:
        if kw in combined:
            return "RESULT"
    for kw in _METHOD_KW:
        if kw in combined:
            return "METHOD"
    for kw in _INTRO_KW:
        if kw in combined:
            return "INTRO"
    for kw in _VISUAL_KW:
        if kw in combined:
            return "VISUAL"
    return "INTRO"


def _predict_block_height(block, columns=2):
    """Estimate rendered height in column-lines for layout planning."""
    btype = block.get("type", "text")
    content = block.get("content") or ""
    lines = content.split("\n")
    n_lines = len(lines)
    cpc = 42 if columns == 2 else 85  # approx chars per rendered column-line

    if btype == "text":
        rendered = 0.0
        for ln in lines:
            if not ln.strip():
                rendered += 0.5
            elif ln.lstrip().startswith("#"):
                rendered += _SEC_HEAD_H
            else:
                rendered += max(1.0, len(ln) / cpc) * _TEXT_LINE_H
        return max(3.0, rendered)

    if btype == "code":
        return n_lines * _CODE_LINE_H + _LISTING_OH

    if btype == "table":
        return max(1, n_lines) * _TABLE_ROW_H + _FLOAT_OH + 2.0

    if btype == "figure":
        b64_len = len(block.get("imageData") or "")
        h = max(8.0, min(35.0, (b64_len / 5120) * 8.0)) if b64_len > 0 else _FIG_DEF_H
        return h + _FLOAT_OH

    if btype == "equation":
        return n_lines * 1.8 + _EQ_OH
    if btype == "heading":
        return _SEC_HEAD_H
    if btype == "references":
        n_refs = max(1, len([l for l in lines if l.strip()]))
        return n_refs * 1.3 + 2.0
    return 4.0


def _find_split_point(lines, target):
    """Find the best line index to split a code listing near *target* lines.
    Prefers a blank line within ±5 of target; falls back to hard split."""
    if target >= len(lines):
        return None
    for delta in range(0, 6):
        for i in [target - delta, target + delta]:
            if 0 <= i < len(lines) and not lines[i].strip():
                return i
    return target


def _layout_preprocess(blocks, columns=2):
    """Simulate column fill and assign float/break hints to each block.

    Returns a dict  {block_id: hint}  where each hint contains:
        role       – semantic label  (INTRO / METHOD / RESULT / VISUAL / SUPPORT)
        height     – predicted height in column-lines
        float_spec – LaTeX float placement specifier  ('!htb', '!t', …)
        full_width – bool  – promote figure/table to double-wide (*) environment
        page_break – bool  – insert \\clearpage before block
        col_break  – bool  – insert \\columnbreak before block (2-col only)
        split_at   – int | None  – source line at which to split an oversized listing
    """
    cap = _COL_CAP_2 if columns == 2 else _COL_CAP_1
    fill = _HEADER_CONS
    hints: dict = {}

    for block in blocks:
        bid = block.get("id") or str(id(block))
        btype = block.get("type", "text")
        role = _classify_block(block)
        h = _predict_block_height(block, columns)
        rem = cap - (fill % cap)

        hint = {
            "role": role,
            "height": round(h, 2),
            "float_spec": "!htb",
            "full_width": bool(block.get("fullWidth", False)),
            "page_break": False,
            "col_break": False,
            "split_at": None,
            "img_height_in": None,  # non-None → constrains \includegraphics height
        }

        if btype == "figure":
            min_fig_in = _MIN_FIG_IN_2 if columns == 2 else _MIN_FIG_IN_1
            avail_in = rem * _COL_LINE_IN

            if h > rem:
                # Figure overflows remaining column space
                if avail_in >= min_fig_in:
                    # Enough room to show at reduced size — reserve 20% for caption+padding
                    hint["img_height_in"] = round(max(min_fig_in, avail_in * 0.80), 2)
                    hint["float_spec"] = "!htb"
                else:
                    # Space too small to be legible — push whole figure to next page
                    hint["page_break"] = True
                    hint["float_spec"] = "!t"
            else:
                # Fits naturally — apply normal float-placement rules
                if h <= 12:
                    hint["float_spec"] = "!htb"
                elif h <= 22:
                    hint["float_spec"] = "!t" if rem < h * 0.5 else "!htb"
                else:
                    hint["float_spec"] = "!t"
                    if h > 28 and columns == 2 and not hint["full_width"]:
                        hint["full_width"] = True
            fill += min(h * 0.25, 8.0)  # floats contribute fraction to tracked fill

        elif btype == "table":
            if h > 15:
                hint["float_spec"] = "!t" if rem < h * 0.4 else "!htb"
            if h > 28 and columns == 2:
                hint["full_width"] = True
            fill += min(h * 0.3, 10.0)

        elif btype == "code":
            # If tiny column remnant and listing won't fit → push to next column
            if rem < 8 and h > rem:
                if columns == 2:
                    hint["col_break"] = True
                else:
                    hint["page_break"] = True
                rem = cap  # reset after injected break
            # Split oversized listing across columns / pages
            max_lst = 38.0 if columns == 2 else 80.0
            if h > max_lst:
                code_lines = (block.get("content") or "").split("\n")
                target = max(10, int((rem - _LISTING_OH) / _CODE_LINE_H))
                hint["split_at"] = _find_split_point(code_lines, target)
            fill += h

        else:
            # Text/equation/heading: avoid orphan start of next column
            if btype == "text" and h > rem and (h - rem) > 4 and rem < 6:
                if columns == 2:
                    hint["col_break"] = True
                else:
                    hint["page_break"] = True
            fill += h

        hints[bid] = hint

    return hints


def _build_latex(meta, blocks, columns=2):
    """Build IEEE LaTeX document using IEEEtran class. columns=1 for single-column."""
    title = _tex_escape(meta.get("title", "Untitled Research Paper"))
    authors_raw = meta.get("authors", "Author Names")
    affiliation = _tex_escape(meta.get("affiliation", ""))
    corresponding = _tex_escape(meta.get("corresponding", ""))
    abstract_text = _tex_escape(meta.get("abstract", ""))
    keywords = _tex_escape(meta.get("keywords", ""))

    # Build IEEE author block
    author_list = [a.strip() for a in authors_raw.split(",") if a.strip()]
    if len(author_list) == 1:
        author_block = (
            f"\\author{{\\IEEEauthorblockN{{{_tex_escape(author_list[0])}}}\n"
            f"\\IEEEauthorblockA{{{affiliation}"
            f"{'\\\\' + corresponding if corresponding else ''}}}}}"
        )
    else:
        entries = "\n\\and\n".join(
            f"\\IEEEauthorblockN{{{_tex_escape(a)}}}" for a in author_list
        )
        author_block = (
            f"\\author{{{entries}\n"
            f"\\IEEEauthorblockA{{{affiliation}"
            f"{'\\\\' + corresponding if corresponding else ''}}}}}"
        )

    abstract_block = ""
    if abstract_text.strip():
        abstract_block = f"\\begin{{abstract}}\n{abstract_text}\n\\end{{abstract}}"

    keywords_block = ""
    if keywords.strip():
        keywords_block = f"\\begin{{IEEEkeywords}}\n{keywords}\n\\end{{IEEEkeywords}}"

    # Run layout preprocessing — assign float specs / break hints per block
    layout_hints = _layout_preprocess(blocks, columns)

    # Build body — track preceding markdown text for caption generation
    body_parts = []
    last_markdown_sentence = ""
    has_references = False
    for b in blocks:
        if b.get("type") == "references":
            has_references = True
        bid = b.get("id") or str(id(b))
        hint = layout_hints.get(bid, {})
        latex = _block_to_latex(b, last_markdown_sentence, hint)
        if b.get("type") == "text":
            # extract last sentence for use as auto-caption
            raw = b.get("content", "").strip()
            sentences = [
                s.strip() for s in re.split(r"(?<=[.!?])\s+", raw) if s.strip()
            ]
            last_markdown_sentence = sentences[-1] if sentences else ""
        else:
            last_markdown_sentence = ""
        if latex:
            body_parts.append(latex)
    body = "\n\n".join(body_parts)

    footer = (
        "\n\\vspace{4pt}\n"
        "{\\tiny\\color{gray}\\noindent\\rule{\\columnwidth}{0.3pt}\\\\\n"
        "Generated from Jupyter Notebook\\,---\\,AutoPaper Engine}\n"
    )

    # Respect columns setting
    doc_class_opts = "conference,onecolumn" if columns == 1 else "conference"
    balance_cmd = "% single-column: balance not needed" if columns == 1 else "\\balance"

    return rf"""\documentclass[{doc_class_opts}]{{IEEEtran}}

% ── Fonts ──────────────────────────────────────────────────────
\usepackage{{times}}
\usepackage{{mathptmx}}

% ── Encoding & Standard ────────────────────────────────────────
\usepackage[T1]{{fontenc}}
\usepackage[utf8]{{inputenc}}
\usepackage{{graphicx}}
\usepackage{{amsmath,amssymb}}
\usepackage{{booktabs}}
\usepackage{{hyperref}}
\usepackage{{cite}}
\usepackage{{balance}}

% ── Code Listings ──────────────────────────────────────────────
\usepackage{{listings}}
\usepackage{{xcolor}}

\definecolor{{codebg}}{{RGB}}{{245,245,245}}
\definecolor{{codeframe}}{{RGB}}{{220,220,220}}
\definecolor{{keywordcolor}}{{RGB}}{{0,0,180}}
\definecolor{{commentcolor}}{{RGB}}{{0,120,0}}
\definecolor{{stringcolor}}{{RGB}}{{163,21,21}}
\definecolor{{PFGreen}}{{HTML}}{{1DAF49}}

\lstset{{
  language=Python,
  backgroundcolor=\color{{codebg}},
  frame=single,
  rulecolor=\color{{codeframe}},
  basicstyle=\ttfamily\footnotesize,
  keywordstyle=\color{{keywordcolor}}\bfseries,
  commentstyle=\color{{commentcolor}}\itshape,
  stringstyle=\color{{stringcolor}},
  numbers=none,
  breaklines=true,
  showstringspaces=false,
  tabsize=2,
  captionpos=b,
  aboveskip=6pt,
  belowskip=4pt,
}}

% ── Float & Caption Spacing ────────────────────────────────────
\setlength{{\textfloatsep}}{{6pt plus 1pt minus 1pt}}
\setlength{{\floatsep}}{{5pt plus 1pt minus 1pt}}
\setlength{{\intextsep}}{{5pt plus 1pt minus 1pt}}
\setlength{{\abovecaptionskip}}{{4pt}}
\setlength{{\belowcaptionskip}}{{-2pt}}

\title{{{title}}}
{author_block}

\begin{{document}}

\maketitle

{abstract_block}

{keywords_block}

{body}

{"" if has_references else "% No references block found"}
{balance_cmd}
{footer}
\end{{document}}
"""


def _block_to_latex(block, prev_markdown="", hint=None):
    """Convert a single block to IEEEtran-compatible LaTeX using layout-aware hints."""
    hint = hint or {}
    title = _tex_escape(block.get("title", "Section"))
    btype = block.get("type", "text")
    content = block.get("content", "")

    # ── Layout break prefix (injected by layout preprocessor) ─────
    if hint.get("page_break"):
        _prefix = "\\clearpage\n"
    elif hint.get("col_break"):
        _prefix = "\\columnbreak\n"
    else:
        _prefix = ""

    # ── Standalone heading block ───────────────────────────────────
    if btype == "heading":
        return _prefix + f"\\section{{\\textcolor{{PFGreen}}{{{title}}}}}"

    # ── Markdown / text block ──────────────────────────────────────
    if btype == "text":
        heading_match = re.match(r"^(#{1,3})\s+(.+)$", content, re.MULTILINE)
        if heading_match:
            level = len(heading_match.group(1))
            h_title = _tex_escape(heading_match.group(2))
            if level == 1:
                sec_cmd = f"\\section{{\\textcolor{{PFGreen}}{{{h_title}}}}}"
            elif level == 2:
                sec_cmd = f"\\subsection{{\\textcolor{{PFGreen}}{{{h_title}}}}}"
            else:
                sec_cmd = f"\\subsubsection{{\\textcolor{{PFGreen}}{{{h_title}}}}}"
        else:
            sec_cmd = f"\\section{{\\textcolor{{PFGreen}}{{{title}}}}}"
        hex_color = _latex_hex_color(block.get("blockColor", ""))
        body_text = _md_to_latex(content)
        if hex_color:
            return (
                _prefix + f"{sec_cmd}\n{{\\color[HTML]{{{hex_color}}}\n{body_text}\n}}"
            )
        return _prefix + f"{sec_cmd}\n{body_text}"

    # ── Code block — with optional column-split for oversized listings ─
    if btype == "code":
        caption_text = _tex_escape(block.get("title", "Code"))
        split_at = hint.get("split_at")
        if split_at is not None:
            code_lines = content.split("\n")
            part1 = "\n".join(code_lines[:split_at])
            part2 = "\n".join(code_lines[split_at:])
            listing = (
                f"\\begin{{lstlisting}}[caption={{\\small {caption_text} (Part 1)}}]\n"
                f"{part1}\n"
                f"\\end{{lstlisting}}\n"
                f"% ── listing continues next column ──\n"
                f"\\vfill\n"
                f"\\begin{{lstlisting}}[caption={{\\small {caption_text} (cont.)}},nolol]\n"
                f"{part2}\n"
                f"\\end{{lstlisting}}"
            )
        else:
            listing = (
                f"\\begin{{lstlisting}}[caption={{\\small {caption_text}}}]\n"
                f"{content}\n"
                f"\\end{{lstlisting}}"
            )
        return _prefix + listing

    # ── Output text / table block ──────────────────────────────────
    if btype == "table":
        # Notebook output text → small inline listing
        if re.match(r"^Output\s+\d+\.\d+", block.get("title", ""), re.IGNORECASE):
            caption_text = _tex_escape(block.get("title", "Output"))
            return _prefix + (
                f"\\begin{{lstlisting}}[caption={{\\small {caption_text}}},language={{}}]\n"
                f"{content}\n"
                f"\\end{{lstlisting}}"
            )
        # Proper data table float — placement driven by layout hint
        float_spec = hint.get("float_spec", "!htb")
        full_width = hint.get("full_width", False)
        env_name = "table*" if full_width else "table"
        col_width = "\\textwidth" if full_width else "\\columnwidth"
        return _prefix + (
            f"\\begin{{{env_name}}}[{float_spec}]\n\\centering\n"
            f"\\caption{{\\small {title}}}\n"
            f"\\begin{{tabular}}{{l}}\n"
            f"\\hline\n"
            f"\\begin{{minipage}}{{{col_width}}}\n"
            f"\\begin{{verbatim}}\n{content}\n\\end{{verbatim}}\n"
            f"\\end{{minipage}}\n"
            f"\\hline\n"
            f"\\end{{tabular}}\n"
            f"\\end{{{env_name}}}"
        )

    # ── Equation ───────────────────────────────────────────────────
    if btype == "equation":
        return _prefix + f"\\begin{{equation}}\n{content}\n\\end{{equation}}"

    # ── Figure float — placement & width driven by layout hint ─────
    if btype == "figure":
        raw_caption = block.get("caption", "") or block.get("title", "")
        if (
            re.match(
                r"^(Output of cell|Generated from output)", raw_caption, re.IGNORECASE
            )
            and prev_markdown
        ):
            raw_caption = prev_markdown
        caption = _tex_escape(raw_caption)
        img_data = block.get("imageData", "")
        float_spec = hint.get("float_spec", "!htb")
        full_width = hint.get("full_width", bool(block.get("fullWidth", False)))
        img_height_in = hint.get("img_height_in")  # None → no height constraint
        env_name = "figure*" if full_width else "figure"
        img_width = "\\textwidth" if full_width else "\\columnwidth"
        if img_data:
            fig_id = block.get("id", str(uuid.uuid4()))[:8]
            fname = f"fig_{fig_id}.png"
            # When height-constrained, let LaTeX scale to whichever bound is hit first
            ig_opts = (
                f"width={img_width},height={img_height_in}in,keepaspectratio"
                if img_height_in
                else f"width={img_width}"
            )
            return _prefix + (
                f"\\begin{{{env_name}}}[{float_spec}]\n"
                f"  \\centering\n"
                f"  \\includegraphics[{ig_opts}]{{{fname}}}\n"
                f"  \\caption{{\\small {caption}}}\n"
                f"  \\label{{fig:{fig_id}}}\n"
                f"\\end{{{env_name}}}"
            )
        return f"% Figure: {title} (no image data)"

    # ── References ─────────────────────────────────────────────────
    if btype == "references":
        lines = [l for l in content.split("\n") if l.strip()]
        if not lines:
            return ""
        items = "\n".join(
            f"\\bibitem{{ref{i + 1}}} {_tex_escape(l)}" for i, l in enumerate(lines)
        )
        return (
            _prefix
            + f"\\begin{{thebibliography}}{{{len(lines)}}}\n{items}\n\\end{{thebibliography}}"
        )

    return ""


def _tex_escape(text):
    text = str(text)
    text = text.replace("\\", "\\textbackslash{}")
    for ch in "#$%&_{}":
        text = text.replace(ch, f"\\{ch}")
    text = text.replace("^", "\\textasciicircum{}")
    text = text.replace("~", "\\textasciitilde{}")
    return text


def _latex_hex_color(value):
    m = re.match(r"^#([0-9a-fA-F]{6})$", str(value or "").strip())
    return m.group(1).upper() if m else ""


def _md_to_latex(md):
    """Convert markdown to LaTeX. Headings already handled by section command."""
    # Strip heading lines
    t = re.sub(r"^#{1,3}\s+.+$", "", md, flags=re.MULTILINE)
    # Escape LaTeX special characters
    t = _tex_escape(t)
    # Inline formatting — bold, italic, monospace
    t = re.sub(r"\*\*(.+?)\*\*", r"\\textbf{\1}", t)
    t = re.sub(r"\*(.+?)\*", r"\\textit{\1}", t)
    t = re.sub(r"`([^`]+)`", r"\\texttt{\1}", t)

    # Unordered lists — collect contiguous runs, wrap in itemize
    def _wrap_unordered(m):
        items = re.sub(r"^[-*]\s+(.+)$", r"\\item \1", m.group(0), flags=re.MULTILINE)
        return "\\begin{itemize}\n" + items + "\\end{itemize}\n"

    t = re.sub(r"((?:^[-*]\s+.+$\n?)+)", _wrap_unordered, t, flags=re.MULTILINE)

    # Ordered lists — collect contiguous runs, wrap in enumerate
    def _wrap_ordered(m):
        items = re.sub(r"^\d+\.\s+(.+)$", r"\\item \1", m.group(0), flags=re.MULTILINE)
        return "\\begin{enumerate}\n" + items + "\\end{enumerate}\n"

    t = re.sub(r"((?:^\d+\.\s+.+$\n?)+)", _wrap_ordered, t, flags=re.MULTILINE)
    # Clean up excessive blank lines
    t = re.sub(r"\n{3,}", "\n\n", t)
    return t.strip()


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    print("\n  PaperForge server starting …")
    print("  Open  http://localhost:5000  in your browser\n")
    # threaded=True lets multiple users compile simultaneously
    app.run(host="0.0.0.0", port=5000, debug=True, threaded=True)
