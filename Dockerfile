# wedit-relay 中继服务：纯 Rust 静态二进制（musl），运行镜像为 scratch，无 shell、无动态库依赖。
# 构建：docker build -t wedit-relay .
# 运行：docker run -d -p 127.0.0.1:4201:4201 wedit-relay --token "$TOKEN"
FROM harbor.a.yunfeiyun.com/library/rust:1.100-alpine3.22 AS builder
WORKDIR /build
# 依赖层与源码层分离：先用占位源码编译依赖，真实源码变更只重编 workspace 内的 crate。
# 根包 wedit 的 build.rs 只在构建 wedit 主二进制时执行，-p wedit-relay 不触发前端构建。
COPY Cargo.toml Cargo.lock build.rs ./
COPY crates/wedit-protocol/Cargo.toml crates/wedit-protocol/Cargo.toml
COPY crates/wedit-relay/Cargo.toml crates/wedit-relay/Cargo.toml
RUN mkdir -p src crates/wedit-protocol/src crates/wedit-relay/src \
    && echo 'fn main() {}' > src/main.rs \
    && echo 'fn main() {}' > crates/wedit-relay/src/main.rs \
    && touch crates/wedit-protocol/src/lib.rs \
    && cargo build --release --locked -p wedit-relay \
    && rm -rf src crates/wedit-protocol/src crates/wedit-relay/src
COPY src src
COPY crates crates
# COPY 保留上下文 mtime，可能早于占位编译产物；touch 强制 cargo 重编真实源码。
RUN find src crates -name '*.rs' -exec touch {} + \
    && cargo build --release --locked -p wedit-relay
RUN apk add --no-cache tzdata

FROM scratch
ENV TZ=Asia/Shanghai
# scratch 没有 tzdata，只放上海一份让 TZ 生效。
COPY --from=builder /usr/share/zoneinfo/Asia/Shanghai /usr/share/zoneinfo/Asia/Shanghai
COPY --from=builder /build/target/release/wedit-relay /wedit-relay
USER 65534:65534
EXPOSE 4201
# 二进制默认回环监听（裸机安全）；容器内必须绑 0.0.0.0 才能被端口映射访问。
# 放 ENTRYPOINT 而非 CMD：docker run 追加参数会整体替换 CMD。容器端口固定 4201，换宿主端口用 -p <host>:4201。
ENTRYPOINT ["/wedit-relay", "--listen", "0.0.0.0:4201"]