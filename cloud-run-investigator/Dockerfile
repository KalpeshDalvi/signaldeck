FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY core.js ai-analyst.js job.js cloud-run-capture.js capture-cloud-run.js endpoint-probe.js probe-endpoint.js endpoint-audit.js ./
ENV NODE_ENV=production
USER node
CMD ["node","job.js"]
