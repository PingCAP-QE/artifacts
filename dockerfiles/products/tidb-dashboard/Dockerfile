ARG BASE_IMG=ghcr.io/pingcap-qe/bases/pd-base:v2026.11.29-12.g81f84ab
FROM $BASE_IMG
COPY --chmod=755 tidb-dashboard /tidb-dashboard
EXPOSE 12333
ENTRYPOINT ["/tidb-dashboard"]
