
FROM node:22-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ffmpeg \
        python3 \
        python3-pip \
        ca-certificates \
        curl \
        git \
    && command -v ffmpeg \
    && ffmpeg -version \
    && pip3 install --no-cache-dir --break-system-packages -U yt-dlp "bgutil-ytdlp-pot-provider==2.0.2" \
    && git clone --depth 1 --single-branch --branch 2.0.2 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil-pot \
    && cd /opt/bgutil-pot/server \
    && npm ci \
    && npx tsc \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

ENV PORT=3001
ENV POT_SERVER_SCRIPT=/opt/bgutil-pot/server/build/main.js
ENV POT_SERVER_PORT=4416

EXPOSE 3001

CMD ["npm", "start"]
