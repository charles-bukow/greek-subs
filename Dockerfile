FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --production --no-audit --no-fund

COPY . .

# HF Spaces (Docker SDK) expects the app to listen on 7860 by default.
#
# EDIT THIS before you build: HF Space URLs are predictable —
# https://<your-username>-<space-name>.hf.space (lowercase, spaces -> dashes) —
# so set it here now rather than waiting to find out after the first build.
ENV PORT=7860
ENV PUBLIC_URL=https://your-username-your-space-name.hf.space

# Same tuning knobs as your LAN .env — change here instead of a Space Variable.
ENV MAX_CONCURRENT_REQUESTS=3
ENV REQUEST_TIMEOUT_MS=15000
ENV LANGS=el

EXPOSE 7860

# HF Spaces run containers as a non-root user — match that here so file
# permissions (cache dirs etc.) behave the same in dev and on HF.
RUN chown -R 1000:1000 /app
USER 1000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:7860/health || exit 1

CMD ["node", "index.js"]
