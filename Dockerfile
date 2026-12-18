FROM node:24-slim AS node
FROM bun:1.4.4-debian AS web
WORKDIR /web
COPY web/package.json web/bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile
COPY web/ ./
# Vite emits different chunk hashes under Bun. Match the release build.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN bun run build

FROM rust:1.100-alpine3.22 AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock build.rs ./
COPY src src
COPY --from=web /web/dist web/dist
# COPY preserves timestamps, so an older checkout can look fresh to Cargo.
ARG WEDIT_VERSION
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/target,sharing=locked \
    cargo clean --release --locked -p web-editor-cli && \
    cargo build --release --locked --bin wedit && cp target/release/wedit /wedit

FROM scratch
COPY --from=builder /wedit /wedit
USER 65534:65534
EXPOSE 4201
ENTRYPOINT ["/wedit"]
CMD ["relay", "--listen", "0.0.0.0:4201"]
