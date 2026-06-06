# Node 20 on Debian slim, then add ffmpeg from the OS package repo.
FROM node:20-slim

# ffmpeg is the whole reason we're not doing this in a Worker.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install deps first for layer caching
COPY package.json ./
RUN npm install --omit=dev

COPY grabber.js ./

# Background worker: no port needed, just run the loop.
CMD ["node", "grabber.js"]
