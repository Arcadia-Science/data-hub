#!/bin/sh
# Installs one version of the test watchers on the Linux machine and switches over to it.
# `test-watchers up --env staging` sends it through Systems Manager, after two lines that set
# COMMIT and APP_URL. It runs as root. Everything up to `docker compose` leaves the containers that
# are running alone, so an install that is cut off changes nothing, and running it again is safe.
set -eu
image=data-hub-test-watcher:$COMMIT

# A second `up` waits here for the first.
exec 9>/var/lock/test-watchers
flock 9

# `docker info` needs the daemon. The other two also work when Docker is only half installed.
if ! docker info >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1 ||
	! docker buildx version >/dev/null 2>&1; then
	export DEBIAN_FRONTEND=noninteractive
	# An install that was cut off here leaves packages half set up, and apt refuses to go on until
	# this has run. It fails if the machine is updating itself, and then there is nothing to repair.
	dpkg --configure -a || true
	# A machine that has just started may still be updating itself. apt waits for the lock on the
	# packages, and not for the one on their lists.
	tries=0
	until apt-get -qq update; do
		tries=$((tries + 1))
		[ "$tries" -lt 60 ] || exit 1
		sleep 10
	done
	apt-get -qq -o DPkg::Lock::Timeout=600 install -y curl docker.io docker-compose-v2 docker-buildx >/dev/null
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 -o "$work/code.tar.gz" \
	"https://codeload.github.com/Arcadia-Science/data-hub/tar.gz/$COMMIT"
mkdir "$work/code"
tar -xzf "$work/code.tar.gz" -C "$work/code" --strip-components 1
docker build --quiet -t "$image" -f "$work/code/packages/test-watchers/Dockerfile" "$work/code"

# The machine's role is out of reach for a container that isn't on the machine's own network, so the
# watchers can't use it.
in_image() {
	docker run --rm --network host -e TEST_WATCHERS_TOKEN "$image" python -m test_watchers.machine "$@"
}
in_image compose-file "$image" "$APP_URL" >"$work/compose.json"
TEST_WATCHERS_TOKEN=$(in_image token)
export TEST_WATCHERS_TOKEN
docker compose -p data-hub-test-watchers -f "$work/compose.json" \
	up -d --quiet-pull --force-recreate --remove-orphans

# Versions that nothing has used for a week.
docker system prune -af --filter until=168h >/dev/null
