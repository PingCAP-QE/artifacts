# syntax=docker/dockerfile:1
ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.11.29-12.g81f84ab
FROM $BASE_IMG
COPY --chmod=755 sync_diff_inspector /sync_diff_inspector
CMD ["/sync_diff_inspector"]
