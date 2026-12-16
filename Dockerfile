FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN git config --global url."https://github.com/".insteadOf ssh://git@github.com/ && npm install --omit=dev
COPY server.js ./
RUN mkdir -p /app/auth && chown -R node:node /app
USER node
ENV NODE_ENV=production PORT=3900 AUTH_DIR=/app/auth TZ=Africa/Cairo
EXPOSE 3900
CMD ["node","server.js"]
