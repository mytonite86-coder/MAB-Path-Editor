"""Inventory individual grants or record verifiable history without revoking legacy access."""
import argparse
import asyncio
import json
import os

from bson import ObjectId
from motor.motor_asyncio import AsyncIOMotorClient

from individual_access import record_grant, remember_legacy_projection


async def reconcile(db, apply=False):
    counts = {"shopify_attributed": 0, "stripe_attributed": 0, "ambiguous": 0, "conflicts": 0}
    ledger = db.individual_purchases
    async for row in db.activation_codes.find({
        "product_id": "mab_s1", "status": "redeemed", "entitlement_status": "complete",
    }):
        identity = row.get("shopify_license_key")
        owner = row.get("redeemed_by")
        receipt = row.get("code_hash")
        if not identity or not receipt or not ObjectId.is_valid(owner) or not await db.users.find_one({"_id": ObjectId(owner)}, {"_id": 1}):
            counts["ambiguous"] += 1
            continue
        if apply:
            await remember_legacy_projection(db.users, owner)
            if not await record_grant(ledger, "shopify", identity, owner, receipt):
                counts["conflicts"] += 1
                continue
        counts["shopify_attributed"] += 1
    async for row in db.payment_transactions.find({
        "product_id": {"$in": ["mab_s1", "mab_s1.5"]},
        "billing_mode": "payment", "processed_upgrade": True,
    }):
        intent = row.get("individual_payment_intent")
        owner = row.get("user_id")
        amount = row.get("amount_total")
        if (not isinstance(intent, str) or not intent.startswith("pi_") or not row.get("session_id")
                or row.get("currency") != "usd" or row.get("payment_status") != "paid"
                or type(amount) is not int or amount <= 0 or not ObjectId.is_valid(owner)
                or not await db.users.find_one({"_id": ObjectId(owner)}, {"_id": 1})):
            counts["ambiguous"] += 1
            continue
        if apply:
            await remember_legacy_projection(db.users, owner)
            if not await record_grant(ledger, "stripe", intent, owner, row["session_id"], amount):
                counts["conflicts"] += 1
                continue
        counts["stripe_attributed"] += 1
    counts["retained_legacy_accounts"] = await db.users.count_documents({
        "$or": [
            {"individual_legacy_access": True},
            {"individual_legacy_access": {"$exists": False}, "$or": [
                {"is_premium": True}, {"entitlements": {"$in": ["mab_s1", "mab_s1.5"]}},
            ]},
        ],
    })
    return counts


async def run(args):
    client = AsyncIOMotorClient(os.environ["MONGO_URL"])
    try:
        db = client[os.environ["DB_NAME"]]
        if args.confirm_grants_complete:
            owner = args.confirm_grants_complete
            if not args.apply or not args.review_reference or not ObjectId.is_valid(owner):
                raise ValueError("Use --apply with an explicit account ID and review reference.")
            if not await db.individual_purchases.find_one({"grant.user_id": owner}):
                raise ValueError("The account has no attributable individual purchase records.")
            result = await db.users.update_one(
                {"_id": ObjectId(owner)},
                {"$set": {"individual_legacy_access": False,
                          "individual_legacy_review_reference": args.review_reference.strip()}},
            )
            return {"reviewed_accounts": result.matched_count}
        return await reconcile(db, args.apply)
    finally:
        client.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Record verified historical purchases only.")
    parser.add_argument("--confirm-grants-complete", metavar="ACCOUNT_ID",
                        help="After owner review, remove an account's ambiguous fallback.")
    parser.add_argument("--review-reference", help="Reference to the owner's documented review.")
    print(json.dumps(asyncio.run(run(parser.parse_args())), sort_keys=True))
