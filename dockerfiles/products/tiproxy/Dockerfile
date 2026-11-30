ARG BASE_IMG=ghcr.io/pingcap-qe/bases/pingcap-base:v2026.11.29-2.g868274e
FROM $BASE_IMG
COPY --chmod=0755 tiproxy tiproxyctl /bin/
COPY --chmod=0644 conf/* /etc/proxy/
EXPOSE 3080 3081 6000
ENTRYPOINT ["/bin/tiproxy", "-conf", "/etc/proxy/proxy.toml"]
