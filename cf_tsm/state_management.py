import hashlib
import json
import os
import sys
import tempfile
import time
import urllib.parse
import zipfile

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
                output=args.output, server=args.server, debug=args.debug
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
    def download_all_states(output="terraform_states_backup.zip", server=False, debug=False):
        headers = {
            "Authorization": get_auth_header()
        }

        if server:
            url = f"{BASE_URL}/api/v1/backup/states"
            debug_print(f"Sending request to {url}", debug)
            debug_print(f"Headers: {redact_headers(headers)}", debug)
            try:
                response = requests.get(url, headers=headers, timeout=REQUEST_TIMEOUT)
            except requests.RequestException as error:
                print(f"Download backup failed: {error.__class__.__name__}")
                return 1
            debug_print(f"Response status code: {response.status_code}", debug)
            if response.status_code == 200:
                with open(output, "wb") as f:
                    f.write(response.content)
                print(f"Backup saved to {output}.")
                return 0
            print(f"Download backup response: {response.status_code}")
            try:
                print(json.dumps(response.json(), indent=2))
            except ValueError:
                pass
            return 1

        list_url = f"{BASE_URL}/api/v1/states"
        debug_print(f"Sending request to {list_url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        try:
            list_response = requests.get(list_url, headers=headers, timeout=REQUEST_TIMEOUT)
        except requests.RequestException as error:
            print(f"Error listing states: {error.__class__.__name__}")
            return 1
        debug_print(f"Response status code: {list_response.status_code}", debug)
        if list_response.status_code != 200:
            print(f"Error listing states: {list_response.status_code}")
            return 1

        try:
            keys = list_response.json()
        except ValueError:
            print("Error listing states: unexpected response")
            return 1
        if not isinstance(keys, list):
            print("Error listing states: unexpected response")
            return 1

        # Write each state into the archive as soon as it arrives, so memory use
        # stays at one state no matter how large the bucket is. The archive is
        # built in a temp file next to the output and only replaces it at the end.
        stored = 0
        failures = []
        manifest = []
        output_dir = os.path.dirname(os.path.abspath(output)) or "."
        temp_path = None
        try:
            descriptor, temp_path = tempfile.mkstemp(
                dir=output_dir, prefix=".tsm-backup-", suffix=".zip"
            )
            os.close(descriptor)
            with zipfile.ZipFile(temp_path, "w", zipfile.ZIP_DEFLATED) as archive:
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
                archive.writestr("MANIFEST.sha256", "".join(manifest))
                if failures:
                    archive.writestr("BACKUP_ERRORS.txt", "\n".join(failures) + "\n")
            os.replace(temp_path, output)
        except BaseException:
            if temp_path and os.path.exists(temp_path):
                os.remove(temp_path)
            raise

        print(
            f"Backup written to {output}: {stored} state(s), {len(failures)} failure(s)."
        )
        return len(failures)
