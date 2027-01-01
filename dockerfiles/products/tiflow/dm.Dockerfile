# syntax=docker/dockerfile:1
ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.12.27-2.g1c002d1
FROM $BASE_IMG
COPY --chmod=755 dm-worker dm-master dmctl /
EXPOSE 8291 8261 8262
