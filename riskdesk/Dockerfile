FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY riskdesk ./riskdesk
RUN useradd --create-home --uid 10001 riskdesk && mkdir -p /app/data && chown riskdesk /app/data
USER riskdesk
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/healthz').status==200 else 1)"
# One worker keeps the in-process daily renewal job single; the database constraints make extra runs harmless anyway.
CMD ["uvicorn", "riskdesk.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
