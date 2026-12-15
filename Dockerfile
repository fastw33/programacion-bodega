FROM node:24-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev

COPY src ./src

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3048
USER node
EXPOSE 3048
CMD ["node", "src/server.js"]
