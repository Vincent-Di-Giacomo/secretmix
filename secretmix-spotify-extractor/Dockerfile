FROM mcr.microsoft.com/playwright:v1.64.1-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.mjs ./
ENV PORT=8787
ENV HOST=0.0.0.0
EXPOSE 8787
CMD ["npm", "start"]
