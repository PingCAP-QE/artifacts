ARG BASE_IMG=ghcr.io/pingcap-qe/bases/tools-base:v2026.12.20-1.g3dfd1a2
FROM $BASE_IMG
COPY pump /pump
COPY drainer /drainer
COPY reparo /reparo
COPY binlogctl /binlogctl
EXPOSE 4000 8249 8250
CMD ["/pump"]
