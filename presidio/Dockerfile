# NamBox's Presidio service (decision 135). Builds for linux/amd64 and linux/arm64
# (the Oracle server is Arm). Reachable only inside the NamBox Docker set: no port is published.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt

COPY recognizers.py analyzer.py app.py ./
COPY tests ./tests
# The image is only built if its own tests pass; then the tests are removed.
RUN python -m unittest discover -s tests && rm -rf tests

RUN useradd --system --no-create-home presidio
USER presidio

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD python -c "import os,urllib.request,sys; p=os.environ.get('PRESIDIO_PORT','3000'); sys.exit(0 if urllib.request.urlopen(f'http://127.0.0.1:{p}/health').status == 200 else 1)"
CMD ["python", "app.py"]
