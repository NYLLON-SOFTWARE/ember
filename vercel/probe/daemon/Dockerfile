FROM node:22-alpine

WORKDIR /app
COPY dist/daemon.mjs ./daemon.mjs

ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "daemon.mjs"]
