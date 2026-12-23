# syntax=docker/dockerfile:1
ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tidb-base:v2026.12.20-1.g3dfd1a2
FROM $BASE_IMG
COPY --chmod=755 tidb-server /tidb-server
EXPOSE 4000
ENTRYPOINT ["/tidb-server"]
