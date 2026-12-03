ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.11.29-12.g81f84ab
FROM $BASE_IMG
COPY --chmod=755 cdc_consumer /cdc_consumer

ENTRYPOINT ["tail", "-f", "/dev/null"]
