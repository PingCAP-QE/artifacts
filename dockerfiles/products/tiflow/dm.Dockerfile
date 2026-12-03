# syntax=docker/dockerfile:1
ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.11.29-12.g81f84ab
FROM $BASE_IMG
COPY --chmod=755 dm-worker dm-master dmctl /
EXPOSE 8291 8261 8262
