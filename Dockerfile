FROM node:24-bookworm-slim AS frontend
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM rust:bookworm AS backend
WORKDIR /build/backend
COPY backend/ ./
RUN cargo build --release --locked

FROM debian:bookworm-slim
WORKDIR /app
COPY --from=backend /build/backend/target/release/makerbucket /usr/local/bin/makerbucket
COPY --from=frontend /build/frontend/dist ./frontend/dist
ENV MAKERBUCKET_CONFIG_DIR=/config \
    MAKERBUCKET_LIBRARY_DIR=/data/media/3d-print/makerbucket \
    MAKERBUCKET_LISTEN=0.0.0.0:28473 \
    MAKERBUCKET_WEB_DIR=/app/frontend/dist
USER 1000:1000
EXPOSE 28473
ENTRYPOINT ["/usr/local/bin/makerbucket"]
