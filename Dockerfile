# ─────────────────────────────────────────────────────────────────────────────
#  PaperForge — Dockerfile
#  Bundled with a TeX Live subset so pdflatex is available in the container.
# ─────────────────────────────────────────────────────────────────────────────
FROM python:3.12-slim

LABEL maintainer="PaperForge"
LABEL description="AI-assisted Jupyter → IEEE PDF converter"

# ── System dependencies ───────────────────────────────────────────────────────
# texlive-publishers ships IEEEtran.cls; texlive-science ships various packages
RUN apt-get update && apt-get install -y --no-install-recommends \
        texlive-latex-base          \
        texlive-latex-extra         \
        texlive-latex-recommended   \
        texlive-fonts-recommended   \
        texlive-fonts-extra         \
        texlive-publishers          \
        texlive-science             \
        lmodern                     \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# ── App setup ─────────────────────────────────────────────────────────────────
WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

# Ensure the uploads dir exists and is writable
RUN mkdir -p uploads && chmod 777 uploads

# ── Runtime ───────────────────────────────────────────────────────────────────
EXPOSE 5000

ENV FLASK_ENV=production
ENV PYTHONUNBUFFERED=1

# 2 worker processes, 120 s timeout (pdflatex can be slow on cold start)
CMD ["gunicorn", "--bind", "0.0.0.0:5000", "--workers", "2", "--timeout", "120", "app:app"]
