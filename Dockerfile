FROM oven/bun:1-alpine

WORKDIR /app

COPY package.json tsconfig.json ./
RUN bun install --production

COPY src ./src
COPY public ./public

# Run as an unprivileged user instead of root.
RUN addgroup -S app && adduser -S app -G app \
  && chown -R app:app /app

ENV NODE_ENV=production
ENV PORT=8080
ENV HOME=/tmp

USER app

EXPOSE 8080

CMD ["bun", "run", "src/server.ts"]
