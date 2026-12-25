#!/bin/sh
set -eu
cd "$(dirname "$(readlink -f "$0")")/.."
docker build -t flicky-web container
docker network inspect flicky-web >/dev/null 2>&1 || docker network create flicky-web
docker volume create flicky-web-log
