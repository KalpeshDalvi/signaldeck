FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY core.js ai-analyst.js job.js cloud-run-capture.js capture-cloud-run.js endpoint-probe.js probe-endpoint.js endpoint-audit.js ./
ENV NODE_ENV=production
USER node
CMD ["node","job.js"]
