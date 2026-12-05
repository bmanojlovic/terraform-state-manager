import hashlib
import io
import json
import os
import sys
import tempfile
import time
import urllib.parse
import zipfile
from contextlib import contextmanager

import requests
from .utils import BASE_URL, get_auth_header, debug_print, redact_headers

# Seconds to wait for the server on each backup request (connect and read).
REQUEST_TIMEOUT = 120
# Client-side backup retries per state for transient failures.
MAX_ATTEMPTS = 3

class StateManager:
    @staticmethod
    def add_parsers(subparsers):
        list_states_parser = subparsers.add_parser("list", help="List Terraform states")
        list_states_parser.add_argument("--project", help="Filter states by project")

        get_state_parser = subparsers.add_parser("get", help="Get a specific Terraform state")
        get_state_parser.add_argument("project", help="Project name")
        get_state_parser.add_argument("state_path", help="State path")

        set_state_parser = subparsers.add_parser("set", help="Set a Terraform state")
        set_state_parser.add_argument("project", help="Project name")
        set_state_parser.add_argument("state_path", help="State path")
        set_state_parser.add_argument("file", help="Path to the state file")

        delete_state_parser = subparsers.add_parser("delete", help="Delete a Terraform state")
        delete_state_parser.add_argument("project", help="Project name")
        delete_state_parser.add_argument("state_path", help="State path")

        download_parser = subparsers.add_parser("download", help="Download all Terraform states")
        download_parser.add_argument(
            "--output",
            default="terraform_states_backup.zip",
            help="Path for the backup ZIP (default: terraform_states_backup.zip)",
        )
        download_parser.add_argument(
            "--server",
            action="store_true",
            help="Ask the server to build the ZIP instead of downloading each state",
        )
        download_parser.add_argument(
            "--project",
            default=None,
            help="Limit the backup to one project",
        )

    @staticmethod
    def handle_action(args):
        if args.state_action == "list":
            StateManager.list_states(args.project, args.debug)
        elif args.state_action == "get":
            StateManager.get_state(args.project, args.state_path, args.debug)
        elif args.state_action == "set":
            StateManager.set_state(args.project, args.state_path, args.file, args.debug)
        elif args.state_action == "delete":
            StateManager.delete_state(args.project, args.state_path, args.debug)
        elif args.state_action == "download":
            failures = StateManager.download_all_states(
                output=args.output,
                server=args.server,
                project=args.project,
                debug=args.debug,
            )
            if failures > 0:
                sys.exit(1)

    @staticmethod
    def list_states(project=None, debug=False):
        url = f"{BASE_URL}/api/v1/states"
        headers = {
            "Authorization": get_auth_header()
        }
        params = {}
        if project:
            params['project'] = project

        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        debug_print(f"Params: {params}", debug)

        response = requests.get(url, headers=headers, params=params)
        debug_print(f"Response status code: {response.status_code}", debug)
        debug_print(f"Response content: {response.text}", debug)

        if response.status_code == 200:
            states = response.json()
            if states:
                print("States:")
                for state in states:
                    print(f"  {state}")
            else:
                print("No states found.")
        elif response.status_code == 401:
            print("Error: Unauthorized. Please check your authentication credentials.")
        else:
            print(f"Error listing states: {response.status_code}")
            print(json.dumps(response.json(), indent=2))

    @staticmethod
    def get_state(project, state_path, debug=False):
        url = f"{BASE_URL}/api/v1/states/{project}/{state_path}"
        headers = {
            "Authorization": get_auth_header()
        }
        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)

        response = requests.get(url, headers=headers)
        debug_print(f"Response status code: {response.status_code}", debug)

        if response.status_code == 200:
            print(response.text)
        else:
            print(f"Error: {response.status_code}")
            print(json.dumps(response.json(), indent=2))

    @staticmethod
    def set_state(project, state_path, file_path, debug=False):
        url = f"{BASE_URL}/api/v1/states/{project}/{state_path}"
        headers = {
            "Authorization": get_auth_header()
        }
        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)

        with open(file_path, 'r') as file:
            state_content = file.read()

        response = requests.post(url, data=state_content, headers=headers)
        debug_print(f"Response status code: {response.status_code}", debug)

        if response.status_code == 200:
            print("State updated successfully")
        else:
            print(f"Error: {response.status_code}")
            print(json.dumps(response.json(), indent=2))

    @staticmethod
    def delete_state(project, state_path, debug=False):
        url = f"{BASE_URL}/api/v1/states/{project}/{state_path}"
        headers = {
            "Authorization": get_auth_header()
        }
        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)

        response = requests.delete(url, headers=headers)
        debug_print(f"Response status code: {response.status_code}", debug)

        if response.status_code == 200:
            print("State deleted successfully")
        else:
            print(f"Error: {response.status_code}")
            print(json.dumps(response.json(), indent=2))

    @staticmethod
    @contextmanager
    def _temp_archive(output):
        """Build the archive next to the output and replace it only on success."""
        output_dir = os.path.dirname(os.path.abspath(output)) or "."
        descriptor, temp_path = tempfile.mkstemp(
            dir=output_dir, prefix=".tsm-backup-", suffix=".zip"
        )
        os.close(descriptor)
        try:
            with zipfile.ZipFile(temp_path, "w", zipfile.ZIP_DEFLATED) as archive:
                yield archive
            os.replace(temp_path, output)
        except BaseException:
            if os.path.exists(temp_path):
                os.remove(temp_path)
            raise

    @staticmethod
    def _finish_archive(archive, manifest, failures):
        archive.writestr("MANIFEST.sha256", "".join(manifest))
        if failures:
            archive.writestr("BACKUP_ERRORS.txt", "\n".join(failures) + "\n")

    @staticmethod
    def _fetch_state_keys(headers, project=None, debug=False):
        list_url = f"{BASE_URL}/api/v1/states"
        debug_print(f"Sending request to {list_url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        request_kwargs = {"headers": headers, "timeout": REQUEST_TIMEOUT}
        if project is not None:
            request_kwargs["params"] = {"project": project}
        try:
            list_response = requests.get(list_url, **request_kwargs)
        except requests.RequestException as error:
            return None, f"Error listing states: {error.__class__.__name__}"
        debug_print(f"Response status code: {list_response.status_code}", debug)
        if list_response.status_code != 200:
            return None, f"Error listing states: {list_response.status_code}"
        try:
            keys = list_response.json()
        except ValueError:
            return None, "Error listing states: unexpected response"
        if not isinstance(keys, list):
            return None, "Error listing states: unexpected response"
        return keys, None

    @staticmethod
    def _fetch_project_archive(headers, project, debug=False):
        """Fetch and validate one project ZIP, retrying transient failures."""
        url = f"{BASE_URL}/api/v1/backup/states"
        debug_print(f"Sending request to {url} for project {project}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        failure = None
        for attempt in range(MAX_ATTEMPTS):
            retry = False
            try:
                response = requests.get(
                    url,
                    headers=headers,
                    params={"project": project},
                    timeout=REQUEST_TIMEOUT,
                )
            except requests.RequestException as error:
                failure = error.__class__.__name__
                retry = True
            else:
                debug_print(f"Response status code: {response.status_code}", debug)
                if response.status_code == 200:
                    archive = None
                    try:
                        archive = zipfile.ZipFile(io.BytesIO(response.content))
                        bad_entry = archive.testzip()
                        if bad_entry is not None:
                            raise zipfile.BadZipFile(bad_entry)
                    except (
                        zipfile.BadZipFile,
                        zipfile.LargeZipFile,
                        OSError,
                        EOFError,
                        ValueError,
                    ):
                        if archive is not None:
                            archive.close()
                        failure = "invalid zip"
                        retry = True
                    else:
                        return archive, None
                else:
                    failure = f"HTTP {response.status_code}"
                    retry = 500 <= response.status_code < 600

            if not retry:
                break
            if attempt < MAX_ATTEMPTS - 1:
                time.sleep(2 ** attempt)
                debug_print(
                    f"Retrying backup of {project} after attempt {attempt + 1}", debug
                )
        return None, failure

    @staticmethod
    def _projects_from_keys(keys, project):
        if project is not None:
            return [project]
        projects = set()
        for key in keys:
            if not isinstance(key, str):
                continue
            first = key.split("/", 1)[0]
            if first:
                projects.add(first)
        return sorted(projects)

    @staticmethod
    def _download_server_archive(output, headers, keys, project, debug=False):
        projects = StateManager._projects_from_keys(keys, project)
        stored = 0
        failures = []
        manifest = []
        with StateManager._temp_archive(output) as archive:
            for name in projects:
                project_archive, failure = StateManager._fetch_project_archive(
                    headers, name, debug
                )
                if project_archive is None:
                    failures.append(f"{name}/\t{failure}")
                    print(f"{name}/: failed ({failure})")
                    continue
                entries = 0
                try:
                    for info in project_archive.infolist():
                        body = project_archive.read(info)
                        if info.filename == "BACKUP_ERRORS.txt":
                            for line in body.decode("utf-8", "replace").splitlines():
                                if line.strip():
                                    failures.append(line)
                            continue
                        archive.writestr(info.filename, body)
                        manifest.append(
                            f"{hashlib.sha256(body).hexdigest()}  {info.filename}\n"
                        )
                        entries += 1
                        stored += 1
                finally:
                    project_archive.close()
                print(f"{name}/: {entries} state(s)")
            StateManager._finish_archive(archive, manifest, failures)

        print(
            f"Backup written to {output}: {stored} state(s), {len(failures)} failure(s)."
        )
        return len(failures)

    @staticmethod
    def download_all_states(
        output="terraform_states_backup.zip", server=False, project=None, debug=False
    ):
        headers = {
            "Authorization": get_auth_header()
        }

        keys, list_failure = StateManager._fetch_state_keys(headers, project, debug)
        if list_failure is not None:
            print(list_failure)
            return 1

        if server:
            return StateManager._download_server_archive(
                output, headers, keys, project, debug
            )

        # Client mode downloads each state separately, so the server never has
        # to build a large archive. A project only narrows what is downloaded.
        if project is not None:
            keys = [
                key
                for key in keys
                if isinstance(key, str) and key.startswith(f"{project}/")
            ]

        # Write each state into the archive as soon as it arrives, so memory use
        # stays at one state no matter how large the bucket is.
        stored = 0
        failures = []
        manifest = []
        with StateManager._temp_archive(output) as archive:
            for key in keys:
                state_url = f"{BASE_URL}/api/v1/states/{urllib.parse.quote(key, safe='/')}"
                debug_print(f"Sending request to {state_url}", debug)
                debug_print(f"Headers: {redact_headers(headers)}", debug)
                body = None
                failure = None
                for attempt in range(MAX_ATTEMPTS):
                    try:
                        state_response = requests.get(
                            state_url, headers=headers, timeout=REQUEST_TIMEOUT
                        )
                    except requests.RequestException as error:
                        failure = f"{key}\t{error.__class__.__name__}"
                        retry = True
                    else:
                        debug_print(
                            f"Response status code: {state_response.status_code}", debug
                        )
                        if state_response.status_code == 200:
                            candidate = state_response.content
                            try:
                                json.loads(candidate)
                            except (TypeError, ValueError):
                                failure = f"{key}\tinvalid JSON"
                                retry = True
                            else:
                                body = candidate
                                retry = False
                        else:
                            failure = f"{key}\tHTTP {state_response.status_code}"
                            retry = 500 <= state_response.status_code < 600

                    if body is not None or not retry:
                        break
                    if attempt < MAX_ATTEMPTS - 1:
                        time.sleep(2 ** attempt)
                        debug_print(
                            f"Retrying {key} after attempt {attempt + 1}", debug
                        )

                if body is None:
                    failures.append(failure)
                    debug_print(f"Failed to download {key}: {failure}", debug)
                    continue
                archive.writestr(key, body)
                manifest.append(f"{hashlib.sha256(body).hexdigest()}  {key}\n")
                stored += 1
            StateManager._finish_archive(archive, manifest, failures)

        print(
            f"Backup written to {output}: {stored} state(s), {len(failures)} failure(s)."
        )
        return len(failures)
