FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        curl=7.88.1-10+deb12u15 \
        dnsutils=1:9.18.49-1~deb12u3 \
        jq=1.6-2.1+deb12u3 \
        wget=1.21.3-1+deb12u1 \
    && ln -sfn /bin/bash /bin/sh \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*
COPY pd-server pd-ctl pd-recover /
EXPOSE 2379 2380
ENTRYPOINT ["/pd-server"]
