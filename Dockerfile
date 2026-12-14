FROM mcr.microsoft.com/playwright:v1.63.0-jammy
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORT=8789
EXPOSE 8789
# Credenciais via variáveis de ambiente (docker run --env-file ...), nunca dentro da imagem.
CMD ["npx", "tsx", "http_mcp_server.ts"]
