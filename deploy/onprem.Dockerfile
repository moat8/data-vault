# Package the installer and its configuration as an archive for a versioned image release.
FROM busybox:1.37
ARG MOAT8_VERSION
WORKDIR /bundle
COPY docker-compose.yml Caddyfile README.md ./
COPY --chmod=755 install.sh ./
RUN test -n "$MOAT8_VERSION" && echo "$MOAT8_VERSION" >VERSION
CMD ["tar", "-c", "."]
