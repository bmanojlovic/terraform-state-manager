import requests
import json
import getpass
import sys
from .utils import BASE_URL, get_auth_header

class ConfigManager:
    @staticmethod
    def add_parsers(subparsers):
        retention_parser = subparsers.add_parser("retention", help="Get or set the borg-style retention policy")
        retention_parser.add_argument("--keep-within-days", type=int, default=None, help="Keep every version newer than N days")
        retention_parser.add_argument("--keep-last", type=int, default=None, help="Keep the N newest versions")
        retention_parser.add_argument("--keep-daily", type=int, default=None, help="Keep one version per day for N days")
        retention_parser.add_argument("--keep-weekly", type=int, default=None, help="Keep one version per ISO week for N weeks")
        retention_parser.add_argument("--keep-monthly", type=int, default=None, help="Keep one version per month for N months")
        retention_parser.add_argument("--keep-yearly", type=int, default=None, help="Keep one version per year for N years")
        init_admin_parser = subparsers.add_parser("init-admin", help="Initialize admin user")
        init_admin_parser.add_argument("--username", required=True, help="Admin username")

    @staticmethod
    def handle_action(args):
        if args.config_action == "retention":
            ConfigManager.handle_retention(args)
        elif args.config_action == "init-admin":
            ConfigManager.init_admin(args.username)

    @staticmethod
    def handle_retention(args):
        updates = {
            "keepWithinDays": args.keep_within_days,
            "keepLast": args.keep_last,
            "keepDaily": args.keep_daily,
            "keepWeekly": args.keep_weekly,
            "keepMonthly": args.keep_monthly,
            "keepYearly": args.keep_yearly,
        }
        updates = {key: value for key, value in updates.items() if value is not None}
        if updates:
            ConfigManager.set_retention(updates)
        else:
            ConfigManager.get_retention()

    @staticmethod
    def get_retention():
        url = f"{BASE_URL}/api/v1/config/retention"
        headers = {
            "Authorization": get_auth_header()
        }
        response = requests.get(url, headers=headers)
        if response.status_code == 200:
            print(json.dumps(response.json(), indent=2))
        else:
            print(f"Get retention response: {response.status_code} - {response.text}")

    @staticmethod
    def set_retention(updates):
        url = f"{BASE_URL}/api/v1/config/retention"
        headers = {
            "Authorization": get_auth_header(),
            "Content-Type": "application/json"
        }
        response = requests.post(url, headers=headers, json=updates)
        if response.status_code != 200:
            print(f"Set retention response: {response.status_code}")
            try:
                print(json.dumps(response.json(), indent=2))
            except ValueError:
                print(response.text)
            sys.exit(1)
        print(f"Set retention response: {response.status_code}")
        print(json.dumps(response.json(), indent=2))

    @staticmethod
    def init_admin(username):
        password = getpass.getpass("Enter admin password: ")
        url = f"{BASE_URL}/api/v1/users"
        headers = {
            "Authorization": get_auth_header(),
            "Content-Type": "application/json"
        }
        data = {
            "username": username,
            "password": password,
            "project": "all",
            "role": "admin"
        }
        response = requests.post(url, headers=headers, json=data)
        print(f"Init admin response: {response.status_code}")
        print(json.dumps(response.json(), indent=2))
        if response.status_code != 201:
            print("Failed to initialize admin user. Please check your authentication token and try again.")
