FROM public.ecr.aws/amazonlinux/amazonlinux:2023.12.20261218.1@sha256:9285a494aa14d4abba53a79af576ac2662b2a13a103beba224293707a8fd253d
RUN yum install -y openssl && yum clean all
WORKDIR /qdrant-on-tidb
COPY serving-service qdrant-api ctl ./
