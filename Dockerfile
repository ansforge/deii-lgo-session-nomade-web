FROM node:24-alpine

WORKDIR /usr/app
ENV NODE_ENV=production \
    CONFIG_FILE=/usr/app/config/config.yml

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY views ./views
COPY public ./public

# Configuration montée en volume : /usr/app/config/config.yml ; base SQLite : /usr/app/data
RUN mkdir -p /usr/app/data && chown node:node /usr/app/data
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
