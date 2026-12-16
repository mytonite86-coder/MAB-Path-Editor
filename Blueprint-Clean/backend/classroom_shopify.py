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
from classroom_purchases import (
    DeliveryPending, PaidClassroomPurchase, ReviewRequired, fulfill_paid_classroom_purchase,
    purchase_key, record_purchase_review,
)
from shopify_delivery import normalize_shopify_customer_email


VARIANTS = {
    "MAB_CLASSROOM_EDUCATION_VARIANT_ID": ("education", 2100),
    "MAB_CLASSROOM_EXPANSION_VARIANT_ID": ("expansion", 2100),
    "MAB_CLASSROOM_PROMOTION_VARIANT_ID": ("promotion", 1500),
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
    item, (kind, cents) = selected[0]
    if build_fulfillment_route({"line_items": [item]})["product_type"] != "ignored":
        raise ReviewRequired("A classroom variant cannot overlap a commercial or service item.")
    seats = item.get("quantity")
    validate_capacity(seats)
    if (item.get("current_quantity", seats) != seats
            or item.get("discount_allocations")
            or usd_cents(item.get("total_discount", "0")) != 0
            or usd_cents(order.get("total_discounts", "0")) != 0
            or usd_cents(item.get("price")) != cents
            or usd_cents(order.get("total_price")) < seats * cents):
        raise ReviewRequired("Classroom quantity or paid price differs from approved terms.")

    recipient = normalize_shopify_customer_email(order).lower()
    expires_at = None
    expands = None
    source = f"shopify:{shop}"
    if kind == "promotion":
        if settings.get("MAB_CLASSROOM_PROMOTION_ENABLED") != "true":
            raise ReviewRequired("Classroom promotion requires owner authorization.")
        try:
            expires_at = datetime.fromisoformat(settings.get("MAB_CLASSROOM_PROMOTION_EXPIRES_AT", ""))
            if expires_at.tzinfo is None:
                raise ValueError()
            expires_at = expires_at.astimezone(timezone.utc)
        except ValueError as exc:
            raise ReviewRequired("Classroom promotion requires a timezone-aware expiry.") from exc
    elif kind == "expansion":
        attrs = [entry.get("value") for entry in order.get("note_attributes") or []
                 if isinstance(entry, dict) and entry.get("name") == "mab_classroom_expansion"]
        ref = attrs[0] if len(attrs) == 1 else None
        match = re.fullmatch(r"([1-9][0-9]{0,24})\.[0-9a-f]{64}", ref or "") if isinstance(ref, str) else None
        if match is None or not hmac.compare_digest(ref, expansion_reference(shop, match[1], recipient)):
            raise ReviewRequired("A verified classroom expansion reference is required.")
        expands = purchase_key(source, match[1])
    return PaidClassroomPurchase(source, order_id, recipient, seats, cents, expires_at, expands)


def register_classroom_shopify_routes(router, orders, licenses, verify_webhook, send_email):
    async def deliver(purchase, code, capacity):
        await asyncio.to_thread(send_email, purchase.recipient, purchase.transaction, code,
                                purchase.seats, capacity, purchase.expires_at)

    @router.post("/shopify/webhooks/classroom-orders-paid")
    async def classroom_order_paid(request: Request):
        order, shop = await verify_webhook(request, "orders/paid")
        try:
            purchase = parse_shopify_purchase(order, shop, os.environ)
            if purchase is None:
                return {"status": "ignored"}
            if purchase.expires_at is not None and purchase.expires_at <= datetime.now(timezone.utc):
                await record_purchase_review(orders, purchase.source, purchase.transaction, "promotion_expired")
                return {"status": "review_required"}
            return await fulfill_paid_classroom_purchase(orders, licenses, purchase, deliver)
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
        return await hold(request, "refunds/create", "refund", "order_id")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Generate an owner-authorized classroom expansion reference.")
    parser.add_argument("shop")
    parser.add_argument("initial_order")
    parser.add_argument("purchaser_email")
    args = parser.parse_args()
    print(expansion_reference(args.shop, args.initial_order, args.purchaser_email))
