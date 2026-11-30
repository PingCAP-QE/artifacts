ARG BASE_IMG=ghcr.io/pingcap-qe/bases/pd-base:v2026.11.29-2.g868274e
FROM $BASE_IMG
COPY --chmod=755 tidb-dashboard /tidb-dashboard
EXPOSE 12333
ENTRYPOINT ["/tidb-dashboard"]
