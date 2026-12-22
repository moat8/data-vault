# Build pinned MinIO server and client releases from source.
FROM golang:1.24-alpine AS build
ARG MINIO_TAG=RELEASE.2025-09-07T16-13-09Z
ARG MC_TAG=RELEASE.2025-08-13T08-35-41Z
RUN apk add --no-cache git
ENV CGO_ENABLED=0 MINIO_RELEASE=RELEASE MC_RELEASE=RELEASE
# The release name is a timestamp; gen-ldflags wants it back as RFC 3339.
RUN for repo in minio:$MINIO_TAG mc:$MC_TAG; do \
      name=${repo%%:*} tag=${repo#*:} && stamp=${tag#RELEASE.} && \
      git clone -q --depth 1 --branch "$tag" "https://github.com/minio/$name" "/src/$name" && \
      cd "/src/$name" && \
      go build -tags kqueue -trimpath \
        -ldflags "$(go run buildscripts/gen-ldflags.go "${stamp%%T*}T$(echo "${stamp#*T}" | tr - :)")" \
        -o "/out/$name" . ; \
    done

FROM alpine:3.22
COPY --from=build /out/minio /out/mc /usr/bin/
EXPOSE 9000
ENTRYPOINT ["minio"]
CMD ["server", "/data"]
