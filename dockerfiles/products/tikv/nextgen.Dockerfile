# syntax=docker/dockerfile:1

ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tikv-base:v2026.12.13-2.g9319e2c
FROM $BASE_IMG
COPY --chmod=755 tikv-server cse-ctl tikv-worker /
ENV MALLOC_CONF="prof:true,prof_active:false"
EXPOSE 20160
ENTRYPOINT ["/tikv-server"]
