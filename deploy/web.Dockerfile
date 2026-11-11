# One of the two web apps (manager-web or hotel-web) as a standalone Next.js server, for the self-hosted server.
#   docker build -f deploy/web.Dockerfile --build-arg APP=manager-web .
# API_URL and STAYOPS_HTTPS are read when Next builds its routes and headers, so they are build arguments. No secret
# enters the image: deploy/web.Dockerfile.dockerignore admits only source, and settings come from the environment.
FROM node:24.18.0-slim AS build
ARG APP
ARG API_URL=http://api:4000
ARG STAYOPS_HTTPS=true
ENV NEXT_TELEMETRY_DISABLED=1 NEXT_OUTPUT_STANDALONE=true API_URL=${API_URL} STAYOPS_HTTPS=${STAYOPS_HTTPS}
WORKDIR /app
COPY . .
# Every workspace, as on Vercel: the apps import types from @stayops/services, whose own dependencies the type check
# needs. Only the traced standalone server reaches the final image.
RUN test -n "$APP" && npm ci && npm run build --workspace "@stayops/${APP}"

FROM node:24.18.0-slim
ARG APP
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 APP=${APP}
WORKDIR /app
COPY --from=build --chown=node:node /app/apps/${APP}/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/${APP}/.next/static ./apps/${APP}/.next/static
USER node
CMD ["sh", "-c", "exec node apps/${APP}/server.js"]
