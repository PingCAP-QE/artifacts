ARG BASE_IMG=ghcr.io/pingcap-qe/bases/pd-base:v2026.12.27-2.g1c002d1
FROM $BASE_IMG
COPY --chmod=755 tidb-dashboard /tidb-dashboard
EXPOSE 12333
ENTRYPOINT ["/tidb-dashboard"]
