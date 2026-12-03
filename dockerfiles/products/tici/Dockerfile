# syntax=docker/dockerfile:1
ARG BASE_IMG=ghcr.io/pingcap-qe/bases/pingcap-base:v2026.11.29-12.g81f84ab
FROM $BASE_IMG
COPY --chmod=755 tici-server /

ENTRYPOINT ["/tici-server"]
