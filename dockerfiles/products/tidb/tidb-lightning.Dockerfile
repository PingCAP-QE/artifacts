# syntax=docker/dockerfile:1
ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.12.20-1.g3dfd1a2
FROM $BASE_IMG
COPY --chmod=755 tidb-lightning tidb-lightning-ctl /
EXPOSE 8289
ENTRYPOINT ["/tidb-lightning"]
