FROM node:20-alpine AS base
WORKDIR /app

# Stage 1: Install all dependencies (including TypeScript compiler)
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

# Stage 2: Compile TypeScript API to dist/
FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build:backend

# Stage 3: Prune devDependencies for lean production runtime
FROM deps AS prod-deps
RUN npm prune --omit=dev && npm cache clean --force

# Stage 4: Production runner
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "const p=process.env.PORT||3000;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
