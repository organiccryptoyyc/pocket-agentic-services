# One image per bundle: bundle.json picks which service this container sells.
FROM node:22-alpine
WORKDIR /app
COPY package.json server.js bundle.json ./
COPY lib ./lib
COPY config ./config
ENV PACK_FILE=bundle.json
# The supplier monitor's watches (Batch 3.4) live here; the supplier pack's compose mounts a named volume on it.
RUN mkdir -p /var/lib/pmic-supplier && chown node:node /var/lib/pmic-supplier
USER node
EXPOSE 8080
CMD ["node", "server.js"]
