# Production container for the Next.js app plus its local FFmpeg renderer.
#
# Build from ai-podcast-clipper-frontend:
#   docker build -t ai-podcast-clipper-web .
# Run with the production environment file (never bake secrets into the image):
#   docker run --env-file /secure/production.env -p 3000:3000 ai-podcast-clipper-web
#
# This image contains FFmpeg/FFprobe and a writable /app/.tmp. It does not
# include Anton; mount a licensed font directory or set the explicit fallback
# variables. Billing stays disabled unless BILLING_ENABLED=true is set.

FROM node:22-bookworm-slim AS base
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY prisma ./prisma
RUN npx prisma generate

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ENV SKIP_ENV_VALIDATION=1
RUN npm run build

FROM base AS runner
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
  NEXT_TELEMETRY_DISABLED=1 \
  PORT=3000 \
  HOSTNAME=0.0.0.0
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
RUN mkdir -p /app/.tmp /app/assets/fonts
EXPOSE 3000
# Liveness only: /api/health is the readiness document and returns 503 when a
# dependency is down. A container host must not restart a healthy process just
# because a dependency is cold or disabled.
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD node -e "const port=process.env.PORT||'3000';fetch('http://127.0.0.1:'+port+'/api/health/live').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
