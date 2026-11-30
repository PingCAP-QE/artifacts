ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.11.29-2.g868274e
FROM $BASE_IMG
COPY --chmod=755 cdc_storage_consumer /cdc_storage_consumer

ENTRYPOINT ["tail", "-f", "/dev/null"]
