FROM public.ecr.aws/amazonlinux/amazonlinux:2023.12.20261204.0@sha256:3e7b0ffe7af430d7af252a12ecb419209afb008e3a3552fab7474ae3e513bbda
RUN yum install -y openssl && yum clean all
WORKDIR /qdrant-on-tidb
COPY serving-service qdrant-api ctl ./
