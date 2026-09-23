FROM node:20-alpine

WORKDIR /app

# Copy dependency manifests
COPY package*.json ./

# Install production dependencies
RUN npm ci --omit=dev

# Copy application files
COPY . .

# Set environment
ENV PORT=5063
ENV NODE_ENV=production

# Expose configured port
EXPOSE 5063

# Start application server
CMD ["npm", "start"]
