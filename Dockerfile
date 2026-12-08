FROM oven/bun:1-alpine

WORKDIR /app

COPY package.json tsconfig.json ./
RUN bun install --production

COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV PORT=80

EXPOSE 80

CMD ["bun", "run", "src/server.ts"]
