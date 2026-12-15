FROM node:24-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev

COPY src ./src

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3048
USER node
EXPOSE 3048
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then(res => { if (!res.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]
CMD ["node", "src/server.js"]
