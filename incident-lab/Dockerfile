FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

# Install security updates for runtime packages flagged in the base image.
RUN apt-get update \
    && apt-get install -y --only-upgrade --no-install-recommends \
        libc-bin libc6 libzstd1 libssl3t64 login.defs openssl openssl-provider-legacy passwd \
    && rm -rf /var/lib/apt/lists/*

ARG SERVICE
ENV SERVICE=${SERVICE}
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

WORKDIR /app
COPY requirements.txt .
RUN pip install --require-hashes --no-cache-dir -r requirements.txt
COPY ${SERVICE}/app.py /app/app.py

RUN useradd --create-home --uid 10001 appuser
USER 10001

EXPOSE 8080
CMD ["opentelemetry-instrument", "gunicorn", "--bind", "0.0.0.0:8080", "--workers", "2", "--threads", "4", "app:app"]
