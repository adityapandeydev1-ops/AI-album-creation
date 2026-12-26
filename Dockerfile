FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    GATHER_DATA_DIR=/var/lib/gather

WORKDIR /app
RUN groupadd --system gather \
    && useradd --system --gid gather --home-dir /app --shell /usr/sbin/nologin gather \
    && mkdir -p /var/lib/gather \
    && chown gather:gather /var/lib/gather

COPY server.py app.js index.html styles.css start-container.sh ./
RUN chmod 755 /app/start-container.sh

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8000')+'/api/health', timeout=3)"

ENTRYPOINT ["/app/start-container.sh"]
