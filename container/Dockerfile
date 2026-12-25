FROM python:3.13-slim-trixie
ADD https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.9/obscura-x86_64-linux-no-render.tar.gz /tmp/obscura.tar.gz
RUN apt-get update \
  && apt-get install -y --no-install-recommends iptables libstdc++6 \
  && rm -rf /var/lib/apt/lists/* \
  && echo '49e252e1d030f367fd1c8cbf62a456b70cbacf4be5e848cb96f39eaec3b5aad5  /tmp/obscura.tar.gz' | sha256sum -c - \
  && mkdir /tmp/obscura && tar -xzf /tmp/obscura.tar.gz -C /tmp/obscura \
  && install -m 755 "$(find /tmp/obscura -name obscura -type f)" /usr/local/bin/obscura \
  && rm -rf /tmp/obscura /tmp/obscura.tar.gz \
  && pip install --no-cache-dir trafilatura==2.0.0 \
  && useradd --uid 1000 --no-create-home web \
  && install -d -o web -g web /log
COPY entrypoint.sh web.py test_web.py /app/
RUN cd /app && LOG_FILE=/tmp/test.jsonl python -W ignore -m unittest -q test_web && rm -rf /app/__pycache__ /app/test_web.py /tmp/test.jsonl
ENTRYPOINT ["/bin/sh", "/app/entrypoint.sh"]
