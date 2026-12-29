# syntax=docker/dockerfile:1
# build requires:
#   - docker >= v23.0
#
# build steps:
#   - git clone --recurse-submodules https://github.com/pingcap/tiflash.git tiflash
#   - docker build -t tiflash -f Dockerfile ./tiflash

########### stage: builder
FROM quay.io/rockylinux/rockylinux:8.10.20240528-ubi AS builder
LABEL org.opencontainers.image.authors="wuhui.zuo@pingcap.com"
LABEL org.opencontainers.image.description="binary builder for TiFlash"
LABEL org.opencontainers.image.source="https://github.com/PingCAP-QE/artifacts"

# The bake scripts come from a release tag, not from the branch head: a branch
# is a moving target for a build that runs with credentials.
# renovate: datasource=github-tags depName=pingcap/tiflash
ARG TIFLASH_REPO=pingcap/tiflash
ARG TIFLASH_REF=v26.3.13
RUN TAR_DIR="tiflash-${TIFLASH_REF#v}"; \
    curl -fsSL "https://github.com/${TIFLASH_REPO}/archive/refs/tags/${TIFLASH_REF}.tar.gz" -o tiflash.tar.gz && \
    tar -zxf tiflash.tar.gz "$TAR_DIR/release-linux-llvm/dockerfiles/misc" && \
    pushd "$TAR_DIR/release-linux-llvm/dockerfiles/misc" && \
    chmod +x * && \
    ./bake_base.sh && ./bake_llvm.sh && ./bake_rest.sh && \
    popd && \
    rm -rf tiflash.tar.gz "$TAR_DIR"

ENV TZ=Asia/Shanghai
RUN ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone

ENV PATH="/opt/cmake/bin:/usr/local/bin/:${PATH}:/usr/local/go/bin:/root/.cargo/bin" \
    LIBRARY_PATH="/usr/local/lib/$(uname -m)-unknown-linux-gnu/:${LIBRARY_PATH}" \
    LD_LIBRARY_PATH="/usr/local/lib/$(uname -m)-unknown-linux-gnu/:${LD_LIBRARY_PATH}" \
    CPLUS_INCLUDE_PATH="/usr/local/include/$(uname -m)-unknown-linux-gnu/c++/v1/:${CPLUS_INCLUDE_PATH}" \
    OPENSSL_ROOT_DIR="/usr/local/opt/openssl" \
    CC=clang \
    CXX=clang++ \
    LD=ld.lld

# The TiFlash root rust-toolchain.toml points to tiflash-proxy, which can
# request nightly-2023-12-28 even though the upstream bake script installs
# nightly-2024-12-12. Include the older pinned toolchain without changing
# the default selected by the upstream bake script.
RUN rustup toolchain install nightly-2023-12-28 --profile minimal \
    --component rustfmt,clippy,rust-src,rust-analyzer

# Check the implicit checkout toolchain and components without network access.
RUN --network=none set -eu; \
    smoke_dir=$(mktemp -d); \
    cd "$smoke_dir"; \
    printf '[toolchain]\nchannel = "nightly-2023-12-28"\ncomponents = ["rustfmt", "clippy", "rust-src", "rust-analyzer"]\nprofile = "minimal"\n' > rust-toolchain.toml; \
    rustc --version; \
    cargo --version; \
    cargo fmt --version; \
    cargo clippy --version; \
    rust-analyzer --version; \
    test -d "$(rustc --print sysroot)/lib/rustlib/src/rust/library"; \
    cd /; \
    rm -rf "$smoke_dir"

########### stage: non-root-builder, used for development with non-root user.
FROM builder AS non-root-builder
# The non-root stage exists to prove a build works without root, so it must
# not carry a passwordless sudo grant.
RUN useradd builder --create-home --shell=/bin/bash --uid=1000 --user-group
USER builder

########### stage: building
FROM builder AS building

ADD . /ws
RUN CARGO_NET_GIT_FETCH_WITH_CLI=true /ws/release-linux-llvm/scripts/build-release.sh
RUN mkdir /ws/output && mv /ws/release-linux-llvm/tiflash /ws/output/tiflash
RUN /ws/output/tiflash/tiflash version

########### stage: Final image
FROM ghcr.io/pingcap-qe/bases/tiflash-base:v2026.12.20-1.g3dfd1a2

ENV LD_LIBRARY_PATH=/tiflash
COPY --from=building /ws/output/tiflash /tiflash

ENTRYPOINT ["/tiflash/tiflash", "server"]

# test it
RUN /tiflash/tiflash version
