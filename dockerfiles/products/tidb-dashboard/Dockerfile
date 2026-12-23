ARG BASE_IMG=ghcr.io/pingcap-qe/bases/pd-base:v2026.12.20-1.g3dfd1a2
FROM $BASE_IMG
COPY --chmod=755 tidb-dashboard /tidb-dashboard
EXPOSE 12333
ENTRYPOINT ["/tidb-dashboard"]
