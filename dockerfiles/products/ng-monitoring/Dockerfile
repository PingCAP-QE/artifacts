ARG BASE_IMG=ghcr.io/pingcap-qe/bases/ng-monitoring-base:v2026.12.20-1.g3dfd1a2
FROM $BASE_IMG
COPY --chmod=755 ng-monitoring-server /ng-monitoring-server
EXPOSE 12020
ENTRYPOINT ["/ng-monitoring-server"]
