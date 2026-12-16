"""Quantity-based classroom refunds, independently of the payment provider."""
from classroom_licenses import digest
from classroom_purchases import DeliveryPending, ReviewRequired


async def record_verified_refund(orders, key, refund_id, quantity, transaction_ids):
    """Accept each verified refund and payment transaction once per order."""
    row = await orders.find_one({"_id": key})
    if row is None or not row.get("purchase"):
        raise ReviewRequired("Original classroom purchase is unavailable.")
    marker = f"refund_events.{digest(refund_id)}"
    receipt = {"quantity": quantity, "transactions": sorted(transaction_ids)}
    seats = row["purchase"]["seats"]
    if type(quantity) is not int or not 1 <= quantity <= seats or not transaction_ids:
        raise ReviewRequired("Refunded classroom quantity or payment evidence is invalid.")
    result = await orders.update_one(
        {"_id": key, marker: {"$exists": False},
         "refund_transactions": {"$nin": list(transaction_ids)},
         "$or": [{"refund_quantity": {"$exists": False}}, {"refund_quantity": {"$lte": seats - quantity}}]},
        {"$set": {marker: receipt, "review_required": True}, "$inc": {"refund_quantity": quantity},
         "$addToSet": {"refund_transactions": {"$each": sorted(transaction_ids)}}},
    )
    if not result.modified_count:
        fresh = await orders.find_one({"_id": key})
        if fresh.get("refund_events", {}).get(digest(refund_id)) != receipt:
            raise ReviewRequired("Refund overlaps another receipt or exceeds the purchased seats.")


async def reconcile_classroom_refunds(orders, licenses, key):
    """Remove only refunded capacity, and invalidate out-of-range seats atomically."""
    for _ in range(12):
        order = await orders.find_one({"_id": key})
        if not order or not order.get("refund_quantity"):
            return False
        purchase = order["purchase"]
        license_id = digest(purchase.get("expands") or key)
        allocation = purchase["seats"]
        expansion_key = digest(key)
        marker = f"applied_refunds.{expansion_key}"
        license_doc = await licenses.find_one({"_id": license_id})
        if not license_doc or (purchase.get("expands") and
                               license_doc.get("expansions", {}).get(expansion_key) != allocation):
            if order.get("delivery_status") == "sending":
                raise DeliveryPending("Refund was recorded while classroom provisioning is in progress.")
            return False
        if not purchase.get("expands") and license_doc["purchased_capacity"] != allocation:
            raise ReviewRequired("Classroom purchase allocation does not match the license.")
        target = order["refund_quantity"]
        previous = license_doc.get("applied_refunds", {}).get(expansion_key, 0)
        if target <= previous:
            return True
        previous_capacity = license_doc["capacity"]
        capacity = previous_capacity - (target - previous)
        if target > allocation or capacity < 0:
            raise ReviewRequired("Refund quantity exceeds the recorded allocation.")
        # Reserve historical generations even after stripping credentials. This
        # prevents delayed sessions returning if new seats are purchased later.
        revoke = {
            f"seats.{seat}.{field}": ""
            for seat in range(capacity + 1, previous_capacity + 1)
            for field in ("holder", "until")
        }
        condition = {marker: previous} if previous else {marker: {"$exists": False}}
        updated = await licenses.update_one(
            {"_id": license_id, "capacity": previous_capacity, **condition},
            {"$set": {"capacity": capacity, marker: target}, "$unset": revoke},
        )
        if updated.modified_count:
            return True
    raise DeliveryPending("Classroom capacity changed concurrently. Retry reconciliation.")
