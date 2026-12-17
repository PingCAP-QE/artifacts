ARG BASE_IMG=ghcr.io/pingcap-qe/bases/pd-base:v2026.12.13-2.g9319e2c
FROM $BASE_IMG
COPY --chmod=755 tidb-dashboard /tidb-dashboard
EXPOSE 12333
ENTRYPOINT ["/tidb-dashboard"]
