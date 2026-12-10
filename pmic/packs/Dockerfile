# One image per bundle: bundle.json picks which service this container sells.
FROM node:22-alpine
WORKDIR /app
COPY package.json server.js bundle.json ./
COPY lib ./lib
COPY config ./config
ENV PACK_FILE=bundle.json
# The supplier monitor's watches (Batch 3.4) and every brief pack's /v1/watch watches (Batch 4.2) live here; each
# pack's compose mounts a named volume on its own directory.
RUN mkdir -p /var/lib/pmic-supplier /var/lib/pmic-watch && chown node:node /var/lib/pmic-supplier /var/lib/pmic-watch
USER node
EXPOSE 8080
CMD ["node", "server.js"]
