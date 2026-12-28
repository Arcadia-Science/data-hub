"""What `install.sh` and `install.ps1` run on a machine on AWS, from the version they installed."""

from __future__ import annotations
import json
import os
import sys

from test_watchers.containers import TOKEN_VARIABLE, compose_file
from test_watchers.pcs import PCS, WINDOWS_PC
from test_watchers.process import WatcherEnvironment, watcher_variables

REGION = "us-west-1"
# Someone creates it by hand, so its value is in no template and no command. The role in
# infra/test-watchers.yaml may read this one parameter.
TOKEN_PARAMETER = "/data-hub/test-watchers/watcher-token"
ENVIRONMENT: WatcherEnvironment = "staging"


def _token() -> str:
    """The watchers' token, with the machine's own role. The variable is for trying this out
    away from AWS."""
    if token := os.environ.get(TOKEN_VARIABLE):
        return token
    import boto3

    client = boto3.client("ssm", region_name=REGION)
    answer = client.get_parameter(Name=TOKEN_PARAMETER, WithDecryption=True)
    return answer["Parameter"]["Value"].strip()


def main(arguments: list[str]) -> None:
    match arguments:
        # Linux. The program itself runs in the containers.
        case ["token"]:
            print(_token())
        case ["compose-file", image, app_url]:
            pcs = PCS.values()
            print(json.dumps(compose_file(pcs, app_url, image=image, environment=ENVIRONMENT)))
        case ["switch", app_url]:
            from test_watchers import windows

            may_delete = WINDOWS_PC.may_delete_files
            variables = watcher_variables(ENVIRONMENT, _token(), may_delete_files=may_delete)
            windows.switch(app_url, variables)
        case ["stop"]:
            from test_watchers import windows

            windows.stop()
        case _:
            sys.exit(f"Unknown command: {' '.join(arguments)}")


if __name__ == "__main__":
    main(sys.argv[1:])
