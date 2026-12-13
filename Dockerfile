# The image tag must match the playwright version in package.json.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg espeak-ng && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
RUN mkdir -p data profiles && chown -R pwuser:pwuser data profiles
USER pwuser
ENV HOST=0.0.0.0
EXPOSE 8080
CMD ["npm", "start"]
