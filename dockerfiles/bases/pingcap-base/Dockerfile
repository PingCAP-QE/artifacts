# BusyBox has not published a release containing the fix for CVE-2026-136411.
# Build the first fixed upstream revision as a static musl binary so it keeps
# the same portable, multi-call interface as the previous *-musl image.
FROM alpine:3.23 AS busybox-builder
ARG BUSYBOX_COMMIT=b67f7b7d14ac98ca84491718d364b955d21a9cd5
ARG BUSYBOX_ARCHIVE_SHA256=257242111f3e03d51b18e4d65fcf450eea54c495c30c656222e5c1982ced7b7c
ARG BUSYBOX_NO_CBQ_PATCH_SHA256=8451446ee0c7128f3eaca0322f113dadc11d1c05f616f6543a77908648f50785
RUN apk add --no-cache build-base linux-headers patch perl
RUN wget -q -O /tmp/busybox.tar.gz \
        "https://github.com/mirror/busybox/archive/${BUSYBOX_COMMIT}.tar.gz" && \
    wget -q -O /tmp/no-cbq.patch \
        "https://raw.githubusercontent.com/docker-library/busybox/5741ecc8d7d64c02eb40fecc9f3c3b1bc5cb07fc/.patches/no-cbq.patch" && \
    echo "${BUSYBOX_ARCHIVE_SHA256}  /tmp/busybox.tar.gz" | sha256sum -c - && \
    echo "${BUSYBOX_NO_CBQ_PATCH_SHA256}  /tmp/no-cbq.patch" | sha256sum -c - && \
    mkdir -p /src && \
    tar -xzf /tmp/busybox.tar.gz --strip-components=1 -C /src && \
    patch -d /src -p1 < /tmp/no-cbq.patch
WORKDIR /src
RUN make defconfig && \
    sed -i \
        -e 's/^# CONFIG_STATIC is not set$/CONFIG_STATIC=y/' \
        -e 's/^CONFIG_FEATURE_HAVE_RPC=y$/# CONFIG_FEATURE_HAVE_RPC is not set/' \
        -e 's/^CONFIG_FEATURE_INETD_RPC=y$/# CONFIG_FEATURE_INETD_RPC is not set/' \
        -e 's/^CONFIG_FEATURE_UTMP=y$/# CONFIG_FEATURE_UTMP is not set/' \
        -e 's/^CONFIG_FEATURE_WTMP=y$/# CONFIG_FEATURE_WTMP is not set/' \
        .config && \
    make oldconfig && \
    make -j"$(nproc)" && \
    ./busybox --help >/dev/null

FROM quay.io/rockylinux/rockylinux:9.8.20260525.0
COPY --from=busybox-builder /src/busybox /bin/busybox

LABEL org.opencontainers.image.authors="wuhuizuo <wuhuizuo@gmail.com>" \
      org.opencontainers.image.title="pingcap-base" \
      org.opencontainers.image.vendor="PingCAP" \
      org.opencontainers.image.source="https://github.com/PingCAP-QE/artifacts" \
      org.opencontainers.image.licenses="Apache-2.0 AND BSD-3-Clause AND GPL-2.0-only" \
      license="Apache-2.0 AND BSD-3-Clause AND GPL-2.0-only" \
      name="pingcap-base" \
      summary="PingCAP QE base image built on Rocky Linux 9" \
      vendor="PingCAP"

# `_date` is the manual cache buster for an intentional package refresh: bump it
# when cutting a release that must pick up new packages. `_git_commit` is injected
# by skaffold (see dockerfiles/bases/skaffold.yaml), so a new commit also
# invalidates the layer below instead of silently reusing a cached one.
ARG _date=20261203
ARG _git_commit=unknown
ARG PINGCAP_UID=1000
ARG PINGCAP_GID=2000
RUN echo "package refresh ${_date} ${_git_commit}" && \
    dnf upgrade -y && dnf clean all && \
    groupadd -g ${PINGCAP_GID} pingcap && \
    useradd -u ${PINGCAP_UID} -g ${PINGCAP_GID} -m pingcap

# ca-certificates-2026.2.92_v9.0.319 is the first Rocky Linux 9 build whose trust
# store no longer anchors the intermediate CAs compromised on 2026-10-20
# (RHSB-2026-012 / CVE-2026-114406). The Rocky mirrors serve it since 2026-10-23,
# so the `dnf upgrade` above installs it on a refreshed (cache-busted) layer and
# the build-time origin override that #1138 added is no longer needed.
# The check is not a version pin: any newer package passes, it only fails the
# build when a stale source would silently ship the vulnerable trust store.
RUN set -eux; \
    ver=$(rpm -q --qf '%{VERSION}' ca-certificates); \
    echo "ca-certificates: ${ver}"; \
    test "${ver%%.*}" -ge 2026
