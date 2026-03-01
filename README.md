# PaperForge 🔥

**Convert Jupyter Notebooks into IEEE conference papers — no LaTeX knowledge required.**

PaperForge is a web app that parses `.ipynb` files into structured, editable research-paper blocks and compiles them to a publication-ready PDF using IEEEtran + pdflatex. An AI-assisted layout engine automatically handles figure sizing, column flow, and code-listing splits.

![Python](https://img.shields.io/badge/Python-3.12-blue?logo=python)
![Flask](https://img.shields.io/badge/Flask-3.x-black?logo=flask)
![License](https://img.shields.io/badge/License-MIT-green)
![CI](https://github.com/Gubs2709/paperforge-web/actions/workflows/ci.yml/badge.svg)

---

## Features

| Feature                      | Detail                                                               |
| ---------------------------- | -------------------------------------------------------------------- |
| **Notebook import**          | Drag-and-drop `.ipynb` — cells parsed into blocks automatically      |
| **Block editor**             | Reorder, rename, edit titles/captions without touching LaTeX         |
| **Live preview**             | HTML preview with zoom, multi-page rendering                         |
| **AI layout engine**         | Classifies cells, predicts heights, smart float placement            |
| **Figure overflow handling** | Resizes figures to fit remaining column space or pushes to next page |
| **Code-listing splits**      | Oversized listings automatically split across columns                |
| **IEEE two-column PDF**      | Compiles via pdflatex with `IEEEtran` class                          |
| **Single-column mode**       | Toggle in Style settings                                             |
| **Export LaTeX**             | Download raw `.tex` for further editing                              |
| **Save / Load project**      | JSON project files for resuming work                                 |

---

## Quick Start (Local)

### Prerequisites

- Python 3.12+
- [MiKTeX](https://miktex.org/download) (Windows) **or** TeX Live (Linux/macOS)
  - Make sure `pdflatex` is on your PATH or installed in the default MiKTeX location

### Install & Run

```bash
# 1. Clone
git clone https://github.com/Gubs2709/paperforge-web.git
cd paperforge-web

# 2. Create virtual environment
python -m venv .venv
# Windows:
.venv\Scripts\activate
# Linux/macOS:
source .venv/bin/activate

# 3. Install dependencies
pip install -r requirements.txt

# 4. Start the server
python app.py
```

Open **http://localhost:5000** in your browser.

---

## Deployment

### Option 1 — Docker (Recommended)

Docker bundles TeX Live so pdflatex is available without any extra setup.

```bash
# Build
docker build -t paperforge .

# Run
docker run -p 5000:5000 paperforge
```

### Option 2 — Render.com (Free tier, one-click)

1. Fork this repo to your GitHub account
2. Go to [render.com](https://render.com) → **New → Blueprint**
3. Connect your GitHub repo — Render auto-detects `render.yaml`
4. Click **Apply** — done

The `render.yaml` in this repo configures a Docker-based web service with 2 Gunicorn workers.

> **Note:** The free tier on Render spins down after inactivity. First request after sleep may take ~30 s while pdflatex cold-starts.

### Option 3 — Railway / DigitalOcean / VPS

Any host that supports Docker containers works:

```bash
# Push to Docker Hub
docker tag paperforge Gubs2709/paperforge:latest
docker push Gubs2709/paperforge:latest
```

Then deploy via your platform's container service.

### Option 4 — Heroku (Procfile)

> Heroku does **not** include pdflatex by default. Add the [TeX Live buildpack](https://github.com/holistics/heroku-buildpack-texlive) first.

```bash
heroku create paperforge-yourname
heroku buildpacks:add --index 1 https://github.com/holistics/heroku-buildpack-texlive
heroku buildpacks:add heroku/python
git push heroku main
```

---

## Project Structure

```
paperforge-web/
├── app.py              # Flask backend — upload, compile, LaTeX generation
├── app.js              # Frontend — block editor, layout engine, PDF pipeline
├── index.html          # UI shell
├── styles.css          # All styling
├── favicon.svg         # App icon
├── requirements.txt    # Python deps (Flask, gunicorn)
├── Dockerfile          # Container with TeX Live + Python
├── render.yaml         # Render.com one-click deploy
├── Procfile            # Heroku / compatible PaaS
├── runtime.txt         # Python version pin
├── .env.example        # Environment variable template
├── .gitignore
└── .github/
    └── workflows/
        └── ci.yml      # GitHub Actions — lint + Docker build check
```

---

## Environment Variables

Copy `.env.example` to `.env` and adjust:

| Variable        | Default | Description                         |
| --------------- | ------- | ----------------------------------- |
| `FLASK_DEBUG`   | `0`     | Set `1` for development auto-reload |
| `MAX_UPLOAD_MB` | `64`    | Maximum `.ipynb` upload size        |
| `PORT`          | `5000`  | Port the server listens on          |

---

## Architecture

```
Browser (app.js)
  │
  ├─ Parse .ipynb  →  state.blocks[]
  ├─ Layout Engine  →  per-block hints (float spec, height, split, overflow)
  ├─ buildLatex()  →  IEEE LaTeX string
  │
  └─ POST /api/compile-latex
          │
          Flask (app.py)
            ├─ _layout_preprocess()  →  layout hints (server-side mirror)
            ├─ _build_latex()        →  LaTeX document
            ├─ pdflatex × 1–3 passes (smart pass count)
            └─ Response: PDF bytes
```

---

## CI / CD

GitHub Actions runs on every push to `main`:

1. **Lint** — `flake8` errors-only check on `app.py`
2. **Import check** — `python -c "import app"` to catch syntax/import errors
3. **Docker build** — verifies `Dockerfile` builds cleanly (includes TeX Live install)

CI badge and clone URLs are configured for **[Gubs2709](https://github.com/Gubs2709)**.

---

## License

MIT
