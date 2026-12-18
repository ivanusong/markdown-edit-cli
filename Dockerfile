# wedit-relay 中继服务：纯 Rust 静态二进制（musl），运行镜像为 scratch，无 shell、无动态库依赖。
# 构建：docker build -t wedit-relay .
# 运行：docker run -d -p 127.0.0.1:4201:4201 wedit-relay --token "$TOKEN"
FROM harbor.a.yunfeiyun.com/library/node:24-slim AS node
FROM harbor.a.yunfeiyun.com/library/bun:1.4.4-debian AS web
WORKDIR /web
COPY web/package.json web/bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile
COPY web/ ./
# Vite emits different chunk hashes under Bun. Match the release build.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN bun run build

FROM harbor.a.yunfeiyun.com/library/rust:1.100-alpine3.22 AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock build.rs ./
COPY src src
COPY --from=web /web/dist web/dist
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/target \
    cargo build --release --locked --bin wedit && cp target/release/wedit /wedit

FROM scratch
ENV TZ=Asia/Shanghai
# scratch 没有 tzdata，只放上海一份让 TZ 生效。
COPY --from=web /usr/share/zoneinfo/Asia/Shanghai /usr/share/zoneinfo/Asia/Shanghai
COPY --from=builder /wedit /wedit
USER 65534:65534
EXPOSE 4201
# 二进制默认回环监听（裸机安全）；容器内必须绑 0.0.0.0 才能被端口映射访问。
# 放 ENTRYPOINT 而非 CMD：docker run 追加参数会整体替换 CMD。容器端口固定 4201，换宿主端口用 -p <host>:4201。
ENTRYPOINT ["/wedit", "relay", "--listen", "0.0.0.0:4201"]
