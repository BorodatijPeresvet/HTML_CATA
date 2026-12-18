FROM node:22-alpine
WORKDIR /app
COPY index.html server.js lookup.js ./
COPY posters ./posters
ENV PORT=8080 DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8080
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
