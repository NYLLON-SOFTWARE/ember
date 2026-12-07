FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY dist/daemon.mjs ./dist/daemon.mjs
COPY dist/daemon.mjs.map ./dist/daemon.mjs.map
COPY web-dist ./web-dist

EXPOSE 8080
CMD ["node", "--enable-source-maps", "dist/daemon.mjs"]
