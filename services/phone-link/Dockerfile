FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY signal.cjs ./
USER node
ENV MY_MATE_PHONE_SIGNAL_BIND=0.0.0.0
EXPOSE 6380
CMD ["node", "signal.cjs"]
