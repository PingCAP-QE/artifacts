FROM ghcr.io/pingcap-qe/bases/pd-base:v2026.11.29-12.g81f84ab
RUN dnf install --allowerasing -y curl \
    && ln -sfn /bin/bash /bin/sh \
    && dnf clean all
COPY pd-server pd-ctl pd-recover /
EXPOSE 2379 2380
ENTRYPOINT ["/pd-server"]
