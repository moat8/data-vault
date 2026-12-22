FROM python:3.13-slim-bookworm
ENV PATH="/opt/venv/bin:$PATH" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
# Bootstrap both pip installations by the Python security advisory's hash before fetching dependencies.
RUN pip_bootstrap='https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl#sha256=fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70' \
    && python -m pip install --no-cache-dir --disable-pip-version-check --no-index --no-deps "$pip_bootstrap" \
    && python -m venv /opt/venv \
    && pip install --no-cache-dir --disable-pip-version-check --no-index --no-deps "$pip_bootstrap" \
    && useradd --uid 10001 --no-create-home converter && mkdir -p /run/moat8-converter && chown 10001:10001 /run/moat8-converter
COPY apps/api/python/moat8_converter/requirements.txt /tmp/requirements.txt
RUN pip install --only-binary=:all: --require-hashes --no-deps -r /tmp/requirements.txt && rm /tmp/requirements.txt && python -m compileall -q -x '/olefile2[.]py$' /opt/venv
WORKDIR /opt/converter
# Readable by the unprivileged user below even when the checkout was made under a strict umask.
COPY --chmod=755 apps/api/python/moat8_converter ./moat8_converter
RUN python -m compileall -q moat8_converter
USER 10001:10001
CMD ["python", "-m", "moat8_converter"]
