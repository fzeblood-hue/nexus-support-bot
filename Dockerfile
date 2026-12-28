FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

# Install production deps first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Bot runtime files (config, code, assets, OCR language data).
COPY index.js config.json avatar.png eng.traineddata ./

# Ticket state directory — mount a volume here on the host to persist it.
RUN mkdir -p data

EXPOSE 3000

CMD ["node", "index.js"]
