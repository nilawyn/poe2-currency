FROM node:24-alpine
WORKDIR /app
COPY scripts/discord-currency-prices.mjs scripts/discord-market-app.mjs ./scripts/
CMD ["node", "scripts/discord-market-app.mjs"]
