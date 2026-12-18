FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY src ./src
COPY public ./public
COPY data ./data
ENV NODE_ENV=production \
    PUBLIC_HOSTED=1 \
    HOST=0.0.0.0 \
    PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
