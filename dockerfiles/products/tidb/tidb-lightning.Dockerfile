# syntax=docker/dockerfile:1
ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.11.29-2.g868274e
FROM $BASE_IMG
COPY --chmod=755 tidb-lightning tidb-lightning-ctl /
EXPOSE 8289
ENTRYPOINT ["/tidb-lightning"]
