FROM public.ecr.aws/amazonlinux/amazonlinux:2023.12.20261211.0@sha256:9de81335e303741c2ec502a073ab4a4f8c81f0fca8c9e69331c60f93960d9072
RUN yum install -y openssl && yum clean all
WORKDIR /qdrant-on-tidb
COPY serving-service qdrant-api ctl ./
