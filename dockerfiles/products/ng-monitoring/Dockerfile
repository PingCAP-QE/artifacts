ARG BASE_IMG=ghcr.io/pingcap-qe/bases/ng-monitoring-base:v2026.12.13-2.g9319e2c
FROM $BASE_IMG
COPY --chmod=755 ng-monitoring-server /ng-monitoring-server
EXPOSE 12020
ENTRYPOINT ["/ng-monitoring-server"]
