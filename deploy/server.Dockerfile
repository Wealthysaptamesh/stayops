# The API, the worker and the migration and operator commands, in one image for the self-hosted server.
# Production dependencies only; the TypeScript source runs through tsx, as on Vercel (Dockerfile.vercel). Compose picks
# the command and working directory for each service. No secret enters the image.
FROM node:24.18.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY . .
RUN npm ci --omit=dev --workspace @stayops/api --workspace @stayops/worker && npm cache clean --force
USER node
WORKDIR /app/apps/api
CMD ["/app/node_modules/.bin/tsx", "src/main.ts"]
