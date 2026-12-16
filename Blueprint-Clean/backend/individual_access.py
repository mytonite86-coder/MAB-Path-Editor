"""Purchase-level individual M.A.B. access. Provider evidence enters through verified handlers."""
import hashlib

from bson import ObjectId
from pymongo.errors import DuplicateKeyError

INDEPENDENT = {
    "mab_s1_subscription", "founder_lifetime", "complimentary_lifetime", "all_products_lifetime",
}
INDIVIDUAL = {"mab_s1", "mab_s1.5"}


def purchase_key(provider, identifier):
    return hashlib.sha256(f"{provider}:{identifier}".encode()).hexdigest()


async def insert_fields(collection, key, fields):
    try:
        await collection.update_one({"_id": key}, {"$setOnInsert": fields}, upsert=True)
    except DuplicateKeyError:
        # Another delivery inserted this identity. Callers compare immutable evidence.
        pass


async def remember_legacy_projection(users, user_id):
    row = await users.find_one({"_id": ObjectId(user_id)})
    if row is None:
        return False
    names = set(row.get("entitlements") or ())
    ambiguous = bool(names & INDIVIDUAL or (row.get("is_premium") and not names & INDEPENDENT))
    await users.update_one(
        {"_id": row["_id"], "individual_legacy_access": {"$exists": False}},
        {"$set": {"individual_legacy_access": ambiguous}},
    )
    return True


async def record_grant(ledger, provider, identifier, user_id, transaction, amount=None):
    key = purchase_key(provider, identifier)
    evidence = {"user_id": user_id, "provider": provider, "transaction": transaction, "amount": amount}
    await insert_fields(ledger, key, {"schema": 1})
    await ledger.update_one({"_id": key, "grant": {"$exists": False}}, {"$set": {"grant": evidence}})
    return (await ledger.find_one({"_id": key})).get("grant") == evidence


async def record_refund(ledger, provider, identifier, receipt, amount=None):
    key = purchase_key(provider, identifier)
    await insert_fields(ledger, key, {"schema": 1})
    # Store receipts by identity. Separate purchases cannot share the same
    # entitlement document even when they map to the same product.
    await ledger.update_one(
        {"_id": key},
        {"$addToSet": {"refunds": {"receipt": receipt, "amount": amount}}},
    )


def is_refunded(record):
    grant = record.get("grant") or {}
    return any(item["amount"] == grant.get("amount") for item in record.get("refunds", ()))


async def resolve_individual_access(ledger, user):
    names = set(user.get("entitlements") or ())
    if names & INDEPENDENT:
        return True
    if "individual_legacy_access" not in user:
        return bool(user.get("is_premium") or names & INDIVIDUAL)
    if user["individual_legacy_access"]:
        return True
    async for row in ledger.find({"grant.user_id": str(user["_id"])}):
        if not is_refunded(row):
            return True
    return False


def individual_order_lines(order, product_id, variant_id):
    """Map each paid line's immutable quantity to the existing code ordinal."""
    result = {}
    ordinal = 1
    if order.get("currency") != "USD":
        return {}
    from decimal import Decimal, InvalidOperation
    for item in order.get("line_items") or []:
        if not isinstance(item, dict):
            continue
        if str(item.get("product_id")) != product_id or str(item.get("variant_id")) != variant_id:
            continue
        line_id = str(item.get("id") or "")
        qty = item.get("quantity")
        if not line_id.isdecimal() or line_id in result or type(qty) is not int or not 1 <= qty <= 10000:
            return {}
        try:
            net = Decimal(str(item["price"])) * qty - Decimal(str(item.get("total_discount", "0")))
            if item.get("discount_allocations") or not net.is_finite() or net <= 0:
                return {}
        except (InvalidOperation, KeyError, TypeError):
            return {}
        result[line_id] = {"first": ordinal, "quantity": qty, "net": str(net)}
        ordinal += qty
    return result


async def remember_shopify_order(orders, shop, order_id, lines):
    if lines:
        await insert_fields(orders, purchase_key(shop, order_id), {"lines": lines})


async def record_shopify_individual_refund(orders, ledger, shop, order_id, payload):
    """Automatically revoke only a fully itemized and settled individual line."""
    order = await orders.find_one({"_id": purchase_key(shop, order_id)})
    if not order or not str(payload.get("id") or "").isdecimal():
        return 0
    # A dollar-only partial refund cannot identify the refunded code unit.
    from decimal import Decimal, InvalidOperation
    try:
        transactions = [t for t in payload.get("transactions") or [] if isinstance(t, dict)
                        and t.get("kind") == "refund" and t.get("status") == "success"
                        and t.get("currency") == "USD" and str(t.get("id") or "").isdecimal()]
        if len({str(t["id"]) for t in transactions}) != len(transactions):
            return 0
        settled = sum((Decimal(str(t["amount"])) for t in transactions), Decimal(0))
        if not settled.is_finite() or settled <= 0:
            return 0
        entries = payload.get("refund_line_items") or []
        if any(not isinstance(entry, dict) for entry in entries):
            return 0
        subtotals = [Decimal(str(e["subtotal"])) for e in entries]
        if any(not n.is_finite() or n < 0 for n in subtotals) or sum(subtotals) > settled:
            return 0
        ids = [str(e.get("line_item_id") or (e.get("line_item") or {}).get("id") or "") for e in entries]
        if len(set(ids)) != len(ids):
            return 0
    except (InvalidOperation, KeyError, TypeError, AttributeError):
        return 0
    count = 0
    for line_id, entry, subtotal in zip(ids, entries, subtotals):
        line = order["lines"].get(line_id)
        if (not line or type(entry.get("quantity")) is not int or
                entry["quantity"] != line["quantity"] or subtotal != Decimal(line["net"])):
            continue
        for unit in range(line["first"], line["first"] + line["quantity"]):
            await record_refund(ledger, "shopify", f"{shop}:{order_id}:{unit}", str(payload["id"]))
            count += 1
    return count
