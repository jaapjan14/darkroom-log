FROM node:20-alpine
WORKDIR /app
# Copy the lockfile too and use `npm ci`, so the image installs the exact
# dependency versions recorded in package-lock.json instead of re-resolving
# the ranges in package.json at build time. Reproducible, matches what's tested.
COPY package.json package-lock.json ./
# The lock is generated on macOS, so it carries sharp's binaries for every
# platform; npm ci pulls the linux glibc set too, which this Alpine (musl)
# image can never load. Drop those in the same layer. The musl build and the
# wasm fallback stay, so image resizing still works.
RUN npm ci --omit=dev \
 && rm -rf node_modules/@img/sharp-libvips-linux-x64 node_modules/@img/sharp-linux-x64
COPY server.js .
COPY lib/ ./lib/
COPY public/ ./public/
RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "server.js"]
