# syntax=docker/dockerfile:1
ARG BASE_IMG=ghcr.io/pingcap-qe/bases/pingcap-base:v2026.12.20-1.g3dfd1a2
FROM $BASE_IMG
COPY --chmod=755 tici-server /

ENTRYPOINT ["/tici-server"]
