"""Fulfill verified classroom transactions without a payment SDK."""
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
import json
from secrets import token_hex

from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from classroom_licenses import add_classroom_seats, digest, issue_classroom_license, now, validate_capacity


class ReviewRequired(ValueError):
    pass


class DeliveryPending(RuntimeError):
    pass


def purchase_key(source: str, transaction: str) -> str:
    return digest(json.dumps(["classroom-purchase-v1", source, transaction], separators=(",", ":")))


@dataclass(frozen=True)
class PaidClassroomPurchase:
    source: str
    transaction: str
    recipient: str
    seats: int
    unit_cents: int
    expires_at: datetime | None = None
    expands: str | None = None
    tier: str = "education"
    line_id: str | None = None
    seats_per_item: int = 1


async def record_purchase_review(orders, source, transaction, reason):
    """Hold future delivery for this order and retain any previously issued access."""
    key = purchase_key(source, transaction)
    update = {"$set": {"review_required": True}, "$addToSet": {"review_reasons": reason}}
    try:
        await orders.update_one({"_id": key}, update, upsert=True)
    except DuplicateKeyError:
        await orders.update_one({"_id": key}, update)


async def fulfill_paid_classroom_purchase(orders, licenses, purchase, deliver, reconcile=None):
    validate_capacity(purchase.seats)
    key = purchase_key(purchase.source, purchase.transaction)
    snapshot = asdict(purchase)
    # Legacy individual-seat purchases used no multiplier. Keep their original
    # snapshot shape so paid-order retries remain idempotent across this release.
    if purchase.seats_per_item == 1:
        snapshot.pop("seats_per_item")
    # An ISO string preserves timezone and fidelity across BSON round trips.
    expiry = snapshot["expires_at"]
    snapshot["expires_at"] = None if expiry is None else expiry.isoformat()
    try:
        await orders.update_one(
            {"_id": key}, {"$setOnInsert": {"review_required": False}}, upsert=True,
        )
    except DuplicateKeyError:
        pass
    await orders.update_one({"_id": key, "purchase": {"$exists": False}},
                            {"$set": {"purchase": snapshot}})
    existing = await orders.find_one({"_id": key})
    if existing["purchase"] != snapshot:
        raise ReviewRequired("Classroom purchase changed across deliveries.")
    if existing.get("review_required"):
        return {"status": "review_required"}
    if existing.get("delivery_status") == "delivered":
        return {"status": "already_delivered"}

    claim = token_hex(16)
    at = now()
    claimed = await orders.find_one_and_update(
        {"_id": key, "review_required": False, "$or": [
            {"delivery_status": {"$exists": False}}, {"delivery_status": "retry"},
            {"delivery_status": "sending", "claimed_at": {"$lt": at - timedelta(minutes=10)}},
        ]},
        {"$set": {"delivery_status": "sending", "claimed_at": at, "claim": claim}},
        return_document=ReturnDocument.AFTER,
    )
    if not claimed:
        latest = await orders.find_one({"_id": key})
        if latest.get("review_required"):
            return {"status": "review_required"}
        if latest.get("delivery_status") == "delivered":
            return {"status": "already_delivered"}
        raise DeliveryPending("Classroom purchase delivery is already in progress.")

    owner = {"_id": key, "claim": claim}
    try:
        code = None
        if purchase.expands:
            original = await orders.find_one({
                "_id": purchase.expands, "purchase.recipient": purchase.recipient,
                "purchase.expands": None, "purchase.expires_at": None,
                "purchase.tier": {"$in": ["education", "promotion"]} if purchase.tier == "education" else purchase.tier,
                "delivery_status": "delivered", "review_required": False,
            })
            if original is None:
                raise ReviewRequired("The original classroom purchase is unavailable for automatic expansion.")
            capacity = await add_classroom_seats(licenses, purchase.expands, key, purchase.seats)
        else:
            code = await issue_classroom_license(
                licenses, key, purchase.seats, pilot_expires_at=purchase.expires_at,
            )
            capacity = purchase.seats

        if reconcile is not None:
            await reconcile(orders, licenses, key)
        if not await orders.find_one({**owner, "review_required": False}, {"_id": 1}):
            raise ReviewRequired("Classroom purchase was held during fulfillment.")
        await deliver(purchase, code, capacity)
        completed = await orders.update_one(
            owner, {"$set": {"delivery_status": "delivered", "capacity_at_delivery": capacity},
                    "$unset": {"claim": "", "claimed_at": ""}},
        )
        if completed.matched_count != 1:
            raise DeliveryPending("Classroom delivery confirmation is pending.")
    except Exception:
        await orders.update_one(
            owner, {"$set": {"delivery_status": "retry"}, "$unset": {"claim": "", "claimed_at": ""}},
        )
        raise
    return {"status": "delivered", "seat_capacity": capacity}
