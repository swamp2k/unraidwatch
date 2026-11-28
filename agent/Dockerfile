FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
RUN apk add --no-cache util-linux
ENV NODE_ENV=production
COPY package.json ./
COPY --from=builder /app/dist ./dist
CMD ["node", "dist/index.js"]
