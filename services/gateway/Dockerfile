FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci && npm cache clean --force
COPY tsconfig.json ./
COPY seed ./seed
COPY src ./src
USER node
EXPOSE 8000
CMD ["./node_modules/.bin/tsx", "src/index.ts"]
