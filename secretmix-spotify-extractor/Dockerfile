FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY server.mjs ./
ENV PORT=8787
ENV HOST=0.0.0.0
EXPOSE 8787
CMD ["npm", "start"]
