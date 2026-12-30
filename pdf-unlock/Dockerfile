# W2-D4: Optional, opt-in in-memory PyMuPDF unlock helper.
# Builds for linux/amd64 and linux/arm64 (prebuilt PyMuPDF==1.28.2 manylinux_2_28_aarch64 wheel).
# Runs on an internal-only Docker network (`read_only: true`, zero disk writes, 256M RAM cap).
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt

COPY app.py ./
COPY tests ./tests
RUN python -m unittest discover -s tests && rm -rf tests

RUN useradd --system --no-create-home pdfunlock
USER pdfunlock

EXPOSE 5002
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD python -c "import os,urllib.request,sys; p=os.environ.get('PDF_UNLOCK_PORT','5002'); sys.exit(0 if urllib.request.urlopen(f'http://127.0.0.1:{p}/health').status == 200 else 1)"
CMD ["python", "app.py"]
