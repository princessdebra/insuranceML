"""Gunicorn settings for the claims API (documentation / template -- not started by this repo).

Run:  gunicorn -c deploy/gunicorn.conf.py main:app
Env (see ../.env.example): API_HOST, API_PORT, WEB_CONCURRENCY.

KEEP WEB_CONCURRENCY=1 until Phase 3. Three things live in process memory and break with >1 worker:
  * the WebSocket ConnectionManager (repair_shop_hub.py) -- chat/notification push only reaches sockets on the same worker
  * the in-app rate-limit counters (http_hardening.py) -- each worker would count separately
  * the background analysis tasks started with BackgroundTasks (routes.py) -- tied to the worker that took the request
"""
import os

bind = f"{os.environ.get('API_HOST', '127.0.0.1')}:{os.environ.get('API_PORT', '8009')}"
workers = int(os.environ.get("WEB_CONCURRENCY", "1"))
worker_class = "uvicorn.workers.UvicornWorker"

# Requests that do OCR / model calls inline can run for minutes under shared-GPU load.
timeout = 300
graceful_timeout = 30   # on SIGTERM, let in-flight requests finish for up to 30 s
keepalive = 5

# Trust X-Forwarded-* only from the local reverse proxy (nginx).
forwarded_allow_ips = "127.0.0.1"

accesslog = "-"
errorlog = "-"
loglevel = "info"
