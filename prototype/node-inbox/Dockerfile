FROM node:24.22.1-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
USER node
ENV DB_PATH=/app/data/inbox.sqlite
CMD ["node", "src/cli.mjs", "run"]
