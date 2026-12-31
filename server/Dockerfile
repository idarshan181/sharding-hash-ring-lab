# Build context is the repo root, so viz/ can be copied next to the server.
FROM node:24-alpine
WORKDIR /srv/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev
COPY server/src ./src
COPY viz /srv/viz
ENV VIZ_DIR=/srv/viz PORT=8001
EXPOSE 8001
CMD ["node", "src/main.ts"]
