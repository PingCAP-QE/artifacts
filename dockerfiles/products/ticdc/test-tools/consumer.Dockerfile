ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.12.27-2.g1c002d1
FROM $BASE_IMG
COPY --chmod=755 cdc_consumer /cdc_consumer

ENTRYPOINT ["tail", "-f", "/dev/null"]
