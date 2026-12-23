"""Shopify webhook adapter for classroom orders. Commercial handlers stay separate."""
import asyncio
import hashlib
import hmac
import os
import re
from datetime import datetime, timezone
from decimal import Decimal

from fastapi import HTTPException, Request

from auth import JWT_SECRET
from fulfillment_router import build_fulfillment_route
from classroom_licenses import validate_capacity
from classroom_eligibility import claim_education_approval, issue_education_approval
from classroom_refunds import record_verified_refund, reconcile_classroom_refunds
from classroom_purchases import (
    DeliveryPending, PaidClassroomPurchase, ReviewRequired, fulfill_paid_classroom_purchase,
    purchase_key, record_purchase_review,
)
from shopify_delivery import normalize_shopify_customer_email


CORPORATE_MINIMUM_SEATS = 4
# Kind, cents per seat, seats granted for each purchased Shopify item.
VARIANTS = {
    "MAB_CLASSROOM_EDUCATION_VARIANT_ID": ("education", 2100, 1),
    "MAB_CLASSROOM_EXPANSION_VARIANT_ID": ("education-expansion", 2100, 1),
    "MAB_CLASSROOM_CORPORATE_VARIANT_ID": ("corporate", 2500, 1),
    "MAB_CLASSROOM_CORPORATE_EXPANSION_VARIANT_ID": ("corporate-expansion", 2500, 1),
    "MAB_CORPORATE_BUNDLE_VARIANT_ID": ("corporate-bundle", 2500, CORPORATE_MINIMUM_SEATS),
    "MAB_CLASSROOM_PROMOTION_VARIANT_ID": ("promotion", 1500, 1),
}


def order_number(value):
    if type(value) not in (int, str) or not re.fullmatch(r"[1-9][0-9]{0,24}", str(value)):
        raise ReviewRequired("A valid Shopify order number is required.")
    return str(value)


def usd_cents(value):
    if type(value) not in (int, str) or not re.fullmatch(r"[0-9]{1,10}(?:\.[0-9]{1,2})?", str(value)):
        raise ReviewRequired("Classroom orders require an exact USD amount.")
    return int(Decimal(str(value)) * 100)


def expansion_reference(shop, order, recipient):
    """Owner-generated reference bound to the initial order and purchaser."""
    order = order_number(order)
    message = f"mab-classroom-expansion-v1\n{shop.lower()}\n{order}\n{recipient.strip().lower()}"
    proof = hmac.new(JWT_SECRET.encode(), message.encode(), hashlib.sha256).hexdigest()
    return f"{order}.{proof}"


def parse_shopify_purchase(order, shop, settings):
    configured = {}
    for name, product in VARIANTS.items():
        variant = settings.get(name, "").strip()
        if variant:
            variant = order_number(variant)
            if variant in configured:
                raise RuntimeError("Classroom variant IDs must be distinct.")
            configured[variant] = product

    selected = [(item, configured[str(item.get("variant_id"))])
                for item in order.get("line_items") or []
                if isinstance(item, dict) and str(item.get("variant_id")) in configured]
    if not selected:
        return None
    if (str(order.get("financial_status") or "").lower() != "paid"
            or order.get("cancelled_at") is not None or order.get("refunds") or order.get("test")):
        return None
    if order.get("currency") != "USD" or order.get("presentment_currency", "USD") != "USD":
        raise ReviewRequired("Classroom checkout currently accepts USD only.")
    order_id = order_number(order.get("id"))
    if len(selected) != 1:
        raise ReviewRequired("Use one classroom variant with the desired seat quantity per order.")
    item, (kind, cents, seats_per_item) = selected[0]
    if build_fulfillment_route({"line_items": [item]})["product_type"] != "ignored":
        raise ReviewRequired("A classroom variant cannot overlap a commercial or service item.")
    quantity = item.get("quantity")
    validate_capacity(quantity)
    seats = quantity * seats_per_item
    validate_capacity(seats)
    if (item.get("current_quantity", quantity) != quantity
            or item.get("discount_allocations")
            or usd_cents(item.get("total_discount", "0")) != 0
            or usd_cents(order.get("total_discounts", "0")) != 0
            or usd_cents(item.get("price")) != cents * seats_per_item
            or usd_cents(order.get("total_price")) < seats * cents):
        raise ReviewRequired("Classroom quantity or paid price differs from approved terms.")

    recipient = normalize_shopify_customer_email(order).lower()
    expands = None
    source = f"shopify:{shop}"
    if kind == "promotion" and settings.get("MAB_CLASSROOM_PROMOTION_ENABLED") != "true":
        raise ReviewRequired("Classroom promotion requires owner authorization.")
    if kind.endswith("-expansion"):
        ref = order_attribute(order, "mab_classroom_expansion")
        match = re.fullmatch(r"([1-9][0-9]{0,24})\.[0-9a-f]{64}", ref or "")
        if match is None or not hmac.compare_digest(ref, expansion_reference(shop, match[1], recipient)):
            raise ReviewRequired("A verified classroom expansion reference is required.")
        expands = purchase_key(source, match[1])
    purchase = PaidClassroomPurchase(
        source, order_id, recipient, seats, cents, expands=expands,
        tier="corporate" if kind == "corporate-bundle" else kind.removesuffix("-expansion"),
        line_id=order_number(item.get("id")), seats_per_item=seats_per_item,
    )
    return purchase, kind


def order_attribute(order, name):
    values = [item.get("value") for item in order.get("note_attributes") or []
              if isinstance(item, dict) and item.get("name") == name]
    return values[0] if len(values) == 1 and isinstance(values[0], str) else None


def refund_evidence(payload, purchase):
    """Require a completed, itemized refund with an unambiguous seat quantity."""
    matches = [entry for entry in payload.get("refund_line_items") or []
               if isinstance(entry, dict) and
               str(entry.get("line_item_id") or (entry.get("line_item") or {}).get("id")) == purchase.get("line_id")]
    if not matches:
        raise ReviewRequired("Refund lacks the original classroom line item.")
    quantity = 0
    seats_per_item = purchase.get("seats_per_item", 1)
    if type(seats_per_item) is not int or seats_per_item < 1:
        raise ReviewRequired("Invalid original seat allocation.")
    for line in matches:
        qty = line.get("quantity")
        if type(qty) is not int or qty < 1 or usd_cents(line.get("subtotal")) != qty * seats_per_item * purchase["unit_cents"]:
            raise ReviewRequired("Refund is not a whole purchased seat or bundle refund.")
        quantity += qty * seats_per_item
    transactions = [t for t in payload.get("transactions") or [] if isinstance(t, dict) and
                    t.get("kind") == "refund" and t.get("status") == "success" and t.get("currency") == "USD"]
    ids = [order_number(t.get("id")) for t in transactions]
    if (not ids or len(ids) != len(set(ids)) or
            sum(usd_cents(t.get("amount")) for t in transactions) < quantity * purchase["unit_cents"]):
        raise ReviewRequired("Refund settlement or currency cannot be verified.")
    return order_number(payload.get("id")), quantity, ids


def register_classroom_shopify_routes(router, orders, licenses, verify_webhook, send_email):
    async def deliver(purchase, code, capacity):
        await asyncio.to_thread(send_email, purchase.recipient, purchase.transaction, code,
                                purchase.seats, capacity, purchase.expires_at)

    @router.post("/shopify/webhooks/classroom-orders-paid")
    async def classroom_order_paid(request: Request):
        order, shop = await verify_webhook(request, "orders/paid")
        try:
            parsed = parse_shopify_purchase(order, shop, os.environ)
            if parsed is None:
                return {"status": "ignored"}
            purchase, kind = parsed
            # New corporate initial purchases must contain at least four seats.
            # Honor a previously recorded purchase on replay without changing its terms.
            if kind == "corporate" and purchase.seats < CORPORATE_MINIMUM_SEATS:
                prior = await orders.find_one({"_id": purchase_key(purchase.source, purchase.transaction)})
                if not prior or not prior.get("purchase"):
                    raise ReviewRequired("Corporate pricing requires at least four initial seats.")
            if kind in ("education", "education-expansion", "promotion"):
                await claim_education_approval(
                    orders, order_attribute(order, "mab_education_approval"),
                    shop, purchase.recipient, kind, purchase.seats, purchase.transaction,
                )
            return await fulfill_paid_classroom_purchase(
                orders, licenses, purchase, deliver, reconcile_classroom_refunds,
            )
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        except (DeliveryPending, RuntimeError) as exc:
            raise HTTPException(503, "Classroom fulfillment is temporarily unavailable.") from exc

    async def hold(request, topic, reason, field):
        payload, shop = await verify_webhook(request, topic)
        try:
            order_id = order_number(payload.get(field))
        except ReviewRequired as exc:
            raise HTTPException(400, str(exc)) from exc
        await record_purchase_review(orders, f"shopify:{shop}", order_id, reason)
        return {"status": "review_required"}

    @router.post("/shopify/webhooks/classroom-orders-cancelled")
    async def classroom_order_cancelled(request: Request):
        return await hold(request, "orders/cancelled", "cancelled", "id")

    @router.post("/shopify/webhooks/classroom-refunds-create")
    async def classroom_refund_created(request: Request):
        payload, shop = await verify_webhook(request, "refunds/create")
        try:
            order_id = order_number(payload.get("order_id"))
        except ReviewRequired as exc:
            raise HTTPException(400, str(exc)) from exc
        source = f"shopify:{shop}"
        await record_purchase_review(orders, source, order_id, "refund")
        key = purchase_key(source, order_id)
        row = await orders.find_one({"_id": key})
        try:
            purchase = row.get("purchase")
            if not purchase:
                return {"status": "review_required"}
            refund_id, quantity, transactions = refund_evidence(payload, purchase)
            await record_verified_refund(orders, key, refund_id, quantity, transactions)
            applied = await reconcile_classroom_refunds(orders, licenses, key)
            return {"status": "revoked" if applied else "held_before_fulfillment"}
        except ReviewRequired:
            return {"status": "review_required"}
        except DeliveryPending as exc:
            raise HTTPException(503, str(exc)) from exc


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Authorize a private classroom purchase.")
    actions = parser.add_subparsers(dest="action", required=True)
    expand = actions.add_parser("expansion")
    expand.add_argument("shop")
    expand.add_argument("initial_order")
    expand.add_argument("purchaser_email")
    approve = actions.add_parser("approve-education")
    approve.add_argument("shop")
    approve.add_argument("purchaser_email")
    approve.add_argument("tier", choices=("education", "education-expansion", "promotion"))
    approve.add_argument("seats", type=int)
    approve.add_argument("expires_at", help="Timezone-aware ISO expiry for the approval, not the license")
    proof = approve.add_mutually_exclusive_group(required=True)
    proof.add_argument("--school-email-verified", dest="method", action="store_const", const="school-email-verified")
    proof.add_argument("--affiliation-verified", dest="method", action="store_const", const="affiliation-verified")
    args = parser.parse_args()
    if args.action == "expansion":
        print(expansion_reference(args.shop, args.initial_order, args.purchaser_email))
    else:
        print(issue_education_approval(
            args.shop, args.purchaser_email, args.tier, args.seats,
            datetime.fromisoformat(args.expires_at), args.method,
        ))
