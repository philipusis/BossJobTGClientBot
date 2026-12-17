FROM node:22-bookworm-slim

# Bothost can mount its deployment directory at /app.
WORKDIR /usr/src/app
ENV NODE_ENV=production

COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY index.js ./
COPY src/ ./src/

USER node
RUN node --input-type=module -e "await import('./src/config.js')"
CMD ["node", "/usr/src/app/index.js"]
