FROM python:3.12-alpine@sha256:cacea6413405af7efdaae645a67f890109dc8a3b5f138162491a2e56e87306a8

RUN apk upgrade --no-cache

ARG SERVICE
ENV SERVICE=${SERVICE}
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

WORKDIR /app
COPY requirements.txt .
RUN pip install --only-binary=:all: --require-hashes --no-cache-dir -r requirements.txt \
    && python -m pip uninstall -y pip
COPY ${SERVICE}/app.py /app/app.py

RUN adduser -D -u 10001 appuser
USER 10001

EXPOSE 8080
CMD ["opentelemetry-instrument", "gunicorn", "--bind", "0.0.0.0:8080", "--workers", "2", "--threads", "4", "app:app"]
