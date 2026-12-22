# Verification derivative only. Neither production image definition is changed.
ARG API_IMAGE
ARG CONVERTER_IMAGE
FROM ${CONVERTER_IMAGE} AS converter_dependencies
FROM ${API_IMAGE} AS verification
COPY --from=converter_dependencies /opt/venv /opt/converter-venv
COPY --from=converter_dependencies /opt/converter/moat8_converter /opt/converter/moat8_converter
COPY apps/api/test/support/remaining-sources-image.mjs /opt/remaining-check/test/support/remaining-sources-image.mjs
COPY apps/api/test/fixtures/experimental /opt/remaining-check/test/fixtures/experimental
COPY apps/api/python/moat8_converter/fixtures/documents /opt/remaining-check/documents
COPY apps/api/python/moat8_converter/tests/fixtures/books /opt/remaining-check/books
CMD ["node", "/opt/remaining-check/test/support/remaining-sources-image.mjs"]
