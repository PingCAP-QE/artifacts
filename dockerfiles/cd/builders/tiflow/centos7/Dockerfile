# syntax=docker/dockerfile:1
# build requires:
#   - docker >= v23.0
#
# build steps:
#   - git clone --recurse-submodules https://github.com/pingcap/tiflow.git tiflow
#   - docker build -t dm -f Dockerfile ./tiflow

########### stage: Builder - cdc
FROM centos:7.9.2009 AS builder-cdc
# CentOS 7 has reached EOL. The official vault still serves x86_64, but its
# aarch64 (altarch) tree is incomplete: yum gets 403 for
# altarch/7/os/aarch64/repodata/*-filelists.sqlite.bz2, so pin aarch64 to the
# archived 7.9.2009 tree on a public mirror.
RUN sed -i s/mirror.centos.org/vault.centos.org/g /etc/yum.repos.d/*.repo \
    && sed -i s/^#.*baseurl=http/baseurl=http/g /etc/yum.repos.d/*.repo \
    && sed -i s/^mirrorlist=http/#mirrorlist=http/g /etc/yum.repos.d/*.repo \
    && ([ "$(arch)" = "x86_64" ] \
        || sed -i 's#baseurl=http://vault\.centos\.org/altarch/\$releasever/#baseurl=https://archive.kernel.org/centos-vault/altarch/7.9.2009/#' /etc/yum.repos.d/*.repo)

# install packages with BuildKit cache mount
# This prevents package cache from being stored in image layers
RUN --mount=type=cache,target=/var/cache/yum \
    rpm --import https://dl.fedoraproject.org/pub/epel/RPM-GPG-KEY-EPEL-7 && \
    yum update -y && \
    yum install -y epel-release deltarpm && \
    yum update -y && \
    yum groupinstall -y "Development Tools"


# install golang toolchain
# renovate: datasource=docker depName=golang
ARG GOLANG_VERSION=1.27.5
RUN OS=linux; ARCH=$([ "$(arch)" = "x86_64" ] && echo amd64 || echo arm64); \
    curl -fsSL https://dl.google.com/go/go${GOLANG_VERSION}.linux-${ARCH}.tar.gz | tar -C /usr/local -xz
ENV PATH=/usr/local/go/bin/:$PATH
LABEL go-version="${GOLANG_VERSION}"



########### stage: Builder - dm
FROM builder-cdc AS builder-dm

# install nodejs toolchain
# renovate: datasource=docker depName=node
ARG NODE_VERSION=16.20.2
# renovate: datasource=github-releases depName=nvm-sh/nvm
ARG NVM_VERSION=v0.41.0
ARG NVM_DIR=/usr/local/nvm
RUN mkdir -p $NVM_DIR && \
    curl -fsSL -o /tmp/nvm-install.sh https://cdn.jsdelivr.net/gh/nvm-sh/nvm@${NVM_VERSION}/install.sh && \
    bash /tmp/nvm-install.sh && \
    rm -f /tmp/nvm-install.sh && \
    . $NVM_DIR/nvm.sh && \
    nvm install ${NODE_VERSION} && \
    nvm use v${NODE_VERSION} && \
    nvm alias default v${NODE_VERSION}
ENV PATH="${NVM_DIR}/versions/node/v${NODE_VERSION}/bin/:${PATH}"
RUN node --version && npm --version && npm install -g yarn

########### stage: Builder - total
FROM builder-dm AS builder
LABEL org.opencontainers.image.authors="wuhui.zuo@pingcap.com"
LABEL org.opencontainers.image.description="binary builder for TiFlow"
LABEL org.opencontainers.image.source="https://github.com/PingCAP-QE/artifacts"

########### stage: non-root-builder, used for development with non-root user.
FROM builder AS non-root-builder
# The non-root stage exists to prove a build works without root, so it must
# not carry a passwordless sudo grant.
RUN useradd builder --create-home --shell=/bin/bash --uid=1000 --user-group
USER builder

########### stage: Buiding cdc
FROM builder-cdc AS building-cdc

COPY . /tiflow
ARG GOPROXY
RUN GOPROXY=${GOPROXY} make cdc -C /tiflow
RUN /tiflow/bin/cdc version

########### stage: Buiding dm
FROM builder-dm AS building-dm

COPY . /tiflow
ARG GOPROXY
RUN GOPROXY=${GOPROXY} make dm-master-with-webui dm-worker dmctl dm-syncer -C /tiflow
RUN /tiflow/bin/dm-master -V
RUN /tiflow/bin/dm-worker -V
RUN /tiflow/bin/dm-syncer -V
RUN /tiflow/bin/dmctl -V

########### stage: Final image - cdc
FROM ghcr.io/pingcap-qe/bases/tools-base:v2026.11.29-12.g81f84ab AS final-cdc

COPY --from=building-cdc /tiflow/bin/cdc /cdc
EXPOSE 8300
CMD ["/cdc"]

# test it
RUN /cdc version


########### stage: Final image - dm
FROM ghcr.io/pingcap-qe/bases/tools-base:v2026.11.29-12.g81f84ab AS final-dm

COPY --from=building-dm /tiflow/bin/dm-master /dm-master
COPY --from=building-dm /tiflow/bin/dm-worker /dm-worker
COPY --from=building-dm /tiflow/bin/dm-syncer /dm-syncer
COPY --from=building-dm /tiflow/bin/dmctl     /dmctl

EXPOSE 8291 8261 8262

# test it
RUN /dm-master -V
RUN /dm-worker -V
RUN /dm-syncer -V
RUN /dmctl -V
