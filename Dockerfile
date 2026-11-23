FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
RUN mkdir /app/data && chown node:node /app/data
USER node
ENV PORT=3000 DATABASE_PATH=/app/data/webhooks.sqlite
EXPOSE 3000
VOLUME ["/app/data"]
CMD ["node", "src/server.js"]
