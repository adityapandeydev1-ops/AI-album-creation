#!/bin/sh
set -eu

mkdir -p "$GATHER_DATA_DIR"
chown gather:gather "$GATHER_DATA_DIR"
exec su --preserve-environment --shell /bin/sh gather -c 'exec python /app/server.py --host 0.0.0.0'
