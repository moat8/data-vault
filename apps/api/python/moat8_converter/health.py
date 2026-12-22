import os
import socket


def main():
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(2)
        connection.connect(os.environ.get('CONVERTER_SOCKET_PATH', '/run/moat8-converter/converter.sock'))


if __name__ == '__main__':
    main()
