"""Operator CLI for issuing approved classroom purchases and pilots, and adding paid seats."""
import argparse
import asyncio
import os
from datetime import datetime

from motor.motor_asyncio import AsyncIOMotorClient

from classroom_licenses import add_classroom_seats, issue_classroom_license


async def run(args):
    client = AsyncIOMotorClient(os.environ["MONGO_URL"])
    try:
        collection = client[os.environ["DB_NAME"]].classroom_licenses
        await collection.create_index("code_hash", unique=True)
        if args.command == "issue":
            return await issue_classroom_license(
                collection, args.purchase, args.seats,
                pilot_expires_at=datetime.fromisoformat(args.pilot_until) if args.pilot_until else None,
            )
        return await add_classroom_seats(collection, args.purchase, args.expansion, args.seats)
    finally:
        client.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    issue = commands.add_parser("issue")
    issue.add_argument("purchase", help="Stable approved purchase or pilot reference")
    issue.add_argument("seats", type=int)
    issue.add_argument("--pilot-until", help="ISO-8601 datetime with timezone")
    expand = commands.add_parser("expand")
    expand.add_argument("purchase")
    expand.add_argument("expansion", help="Stable approved expansion reference")
    expand.add_argument("seats", type=int)
    args = parser.parse_args()
    try:
        print(asyncio.run(run(args)))
    except ValueError as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
