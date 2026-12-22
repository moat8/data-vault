# The integration suite's OpenSSH bastion:
# `docker-compose.dev.yml`'s `bastion`, forwarding to the customer PostgreSQL and to the compose
# Postgres. One OpenSSH version under one policy — what it cannot prove is OpenSSH 7.x, a FIPS kernel,
# or any other sshd.
FROM alpine:3.22
RUN apk add --no-cache openssh-server openssh-keygen \
 && ssh-keygen -A \
 && echo 'root:bastion-admin' | chpasswd
COPY sshd_config /etc/ssh/sshd_config
COPY bastion-admin /usr/local/bin/bastion-admin
RUN chmod 755 /usr/local/bin/bastion-admin && /usr/sbin/sshd -t
EXPOSE 22
# The log goes to a file root's admin command can read back (`auth-log`), not to the container's stderr.
CMD ["/usr/sbin/sshd", "-D", "-E", "/var/log/sshd.log"]
