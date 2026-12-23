import asyncio
import base64
import hashlib
import hmac
import json
import os
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI
from mongomock_motor import AsyncMongoMockClient
from motor.motor_asyncio import AsyncIOMotorClient

from classroom_eligibility import issue_education_approval
from classroom_licenses import issue_classroom_license, register_classroom_routes
from classroom_purchases import purchase_key
from classroom_shopify import expansion_reference, register_classroom_shopify_routes
from server import verified_shopify_webhook


SHOP = "classroom-fixture.myshopify.com"
BUYER = "department@example.org"
SECRET = b"classroom-fixture-webhook"


def order(number=100, variant=91, size=3, price="21.00", **changes):
    attrs = list(changes.pop("note_attributes", []))
    tier = {91: "education", 92: "education-expansion", 93: "promotion"}.get(variant)
    if tier and not any(a["name"] == "mab_education_approval" for a in attrs):
        token = issue_education_approval(SHOP, BUYER, tier, size,
            datetime.now(timezone.utc) + timedelta(days=1), "school-email-verified")
        attrs.append({"name": "mab_education_approval", "value": token})
    return {
        "note_attributes": attrs, "id": number, "financial_status": "paid", "currency": "USD",
        "email": BUYER, "total_price": str(float(price) * size),
        "line_items": [{"id": number * 10, "variant_id": variant, "quantity": size, "price": price}],
        **changes,
    }


async def event(client, suffix, topic, payload, *, signed=True):
    body = json.dumps(payload).encode()
    signature = base64.b64encode(hmac.new(SECRET, body, hashlib.sha256).digest()).decode()
    return await client.post("/shopify/webhooks/classroom-" + suffix, content=body, headers={
        "X-Shopify-Hmac-Sha256": signature if signed else "invalid",
        "X-Shopify-Shop-Domain": SHOP, "X-Shopify-Topic": topic,
    })


async def paid(client, payload):
    return await event(client, "orders-paid", "orders/paid", payload)


async def activate(client, code, seat):
    key = await client.post("/classroom/challenge", json={"code": code, "seat": seat})
    assert key.status_code == 200, key.text
    secret = key.json()["key"]
    result = await client.post("/classroom/activate", json={"code": code, "key": secret})
    assert result.status_code == 200, result.text
    return secret


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def setup(monkeypatch):
    uri = os.environ.get("MAB_TEST_CLASSROOM_MONGO")
    client = AsyncIOMotorClient(uri) if uri else AsyncMongoMockClient()
    db = client["mab_purchase_test_" + uuid4().hex]
    await db.licenses.create_index("code_hash", unique=True)
    for key, value in {
        "SHOPIFY_SHOP_DOMAIN": SHOP, "SHOPIFY_WEBHOOK_SECRET": SECRET.decode(),
        "MAB_ACTIVATION_ENCRYPTION_KEY": Fernet.generate_key().decode(),
        "MAB_CLASSROOM_EDUCATION_VARIANT_ID": "91",
        "MAB_CLASSROOM_EXPANSION_VARIANT_ID": "92",
        "MAB_CLASSROOM_PROMOTION_VARIANT_ID": "93",
        "MAB_CLASSROOM_PROMOTION_ENABLED": "false",
        "MAB_CLASSROOM_CORPORATE_VARIANT_ID": "94",
        "MAB_CLASSROOM_CORPORATE_EXPANSION_VARIANT_ID": "95",
        "MAB_CORPORATE_BUNDLE_VARIANT_ID": "96",
    }.items():
        monkeypatch.setenv(key, value)
    sent = []
    unavailable = [False]

    def send(*args):
        if unavailable[0]:
            raise RuntimeError("Fixture mail outage")
        sent.append(args)

    app = FastAPI()
    register_classroom_routes(app, db.licenses)
    register_classroom_shopify_routes(app, db.orders, db.licenses, verified_shopify_webhook, send)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as api:
        yield api, db, sent, unavailable
    await client.drop_database(db.name)
    client.close()


@pytest.mark.anyio
async def test_paid_concurrent_retries_issue_one_lifetime_license(setup):
    api, db, sent, _ = setup
    responses = await asyncio.gather(*(paid(api, order()) for _ in range(8)))
    assert any(r.json().get("status") == "delivered" for r in responses)
    assert all(r.status_code in (200, 503) for r in responses)
    assert (await paid(api, order())).json()["status"] == "already_delivered"
    assert await db.licenses.count_documents({}) == 1
    assert len(sent) == 1
    assert sent[0][:2] == (BUYER, "100")
    assert sent[0][3:] == (3, 3, None)
    await activate(api, sent[0][2], 3)
    assert (await api.post("/classroom/challenge", json={"code": sent[0][2], "seat": 4})).status_code == 401
    assert (await paid(api, order(size=4))).status_code == 409


@pytest.mark.anyio
async def test_unpaid_unapproved_and_invalid_events_never_issue_access(setup):
    api, db, sent, _ = setup
    for payload in (order(financial_status="pending"), order(financial_status="partially_paid"),
                    order(cancelled_at="2030-01-01"), order(refunds=[{}]), order(test=True)):
        assert (await paid(api, payload)).json()["status"] == "ignored"
    assert (await paid(api, order(price="0.00"))).status_code == 409
    assert (await paid(api, order(variant=93, price="15.00"))).status_code == 409
    assert (await paid(api, order(total_discounts="2.00"))).status_code == 409
    assert (await paid(api, order(currency="CAD"))).status_code == 409
    assert (await event(api, "orders-paid", "orders/paid", order(), signed=False)).status_code == 401
    assert not sent and await db.licenses.count_documents({}) == 0


@pytest.mark.anyio
async def test_cancellation_holds_and_ambiguous_refund_needs_review(setup):
    api, db, sent, _ = setup
    assert (await event(api, "orders-cancelled", "orders/cancelled", {"id": 100})).status_code == 200
    assert (await paid(api, order())).json()["status"] == "review_required"
    assert not sent
    assert (await paid(api, order(101))).status_code == 200
    code = sent[0][2]
    key = await activate(api, code, 1)
    assert (await event(api, "refunds-create", "refunds/create", {"order_id": 101})).status_code == 200
    assert (await paid(api, order(101))).json()["status"] == "review_required"
    assert (await api.post("/classroom/validate", json={"key": key})).status_code == 200
    assert (await db.orders.find_one({"_id": purchase_key("shopify:" + SHOP, "101")}))["review_required"]


@pytest.mark.anyio
async def test_expansion_is_bound_to_buyer_and_adds_seats_once(setup):
    api, db, sent, _ = setup
    await paid(api, order())
    code = sent[0][2]
    key = await activate(api, code, 1)
    reference = expansion_reference(SHOP, "100", BUYER)
    expansion = order(102, variant=92, size=2,
                      note_attributes=[{"name": "mab_classroom_expansion", "value": reference}])
    assert (await paid(api, {**expansion, "email": "other@example.org"})).status_code == 409
    assert (await paid(api, {**expansion, "note_attributes": []})).status_code == 409
    assert (await paid(api, expansion)).json()["seat_capacity"] == 5
    assert (await paid(api, expansion)).json()["status"] == "already_delivered"
    assert len(sent) == 2 and sent[1][2] is None
    assert await db.licenses.count_documents({}) == 1
    assert (await api.post("/classroom/validate", json={"key": key})).json()["capacity"] == 5
    await activate(api, code, 5)


@pytest.mark.anyio
async def test_mail_outage_retries_without_reissuing_or_disabling_lifetime_access(setup):
    api, db, sent, unavailable = setup
    await paid(api, order())
    key = await activate(api, sent[0][2], 1)
    unavailable[0] = True
    assert (await paid(api, order(103))).status_code == 503
    assert (await api.post("/classroom/validate", json={"key": key})).status_code == 200
    unavailable[0] = False
    assert (await paid(api, order(103))).json()["status"] == "delivered"
    assert await db.licenses.count_documents({}) == 2
    assert len(sent) == 2


@pytest.mark.anyio
async def test_authorized_promotion_is_lifetime_and_operator_pilot_is_time_limited(setup, monkeypatch):
    api, db, sent, _ = setup
    expiry = datetime.now(timezone.utc) + timedelta(days=1)
    monkeypatch.setenv("MAB_CLASSROOM_PROMOTION_ENABLED", "true")
    assert (await paid(api, order(104, variant=93, price="15.00"))).status_code == 200
    assert sent[0][-1] is None
    await activate(api, sent[0][2], 1)
    pilot = await issue_classroom_license(db.licenses, "approved-free-pilot", 2, pilot_expires_at=expiry)
    await activate(api, pilot, 2)
    assert len(sent) == 1
    await db.licenses.update_one({"expires_at": {"$ne": None}}, {"$set": {"expires_at": datetime.now(timezone.utc) - timedelta(days=1)}})
    assert (await api.post("/classroom/challenge", json={"code": pilot, "seat": 2})).status_code == 401
    assert (await api.post("/classroom/challenge", json={"code": sent[0][2], "seat": 1})).status_code == 200


def refund(number, receipt, seats, cents=2100):
    amount = f"{seats * cents / 100:.2f}"
    return {"id": receipt, "order_id": number,
            "refund_line_items": [{"line_item_id": number * 10, "quantity": seats, "subtotal": amount}],
            "transactions": [{"id": receipt * 10, "kind": "refund", "status": "success",
                              "currency": "USD", "amount": amount}]}


@pytest.mark.anyio
async def test_exact_refunds_preserve_unrelated_capacity_and_revoke_sessions(setup):
    api, db, sent, _ = setup
    assert (await paid(api, order())).status_code == 200
    code = sent[0][2]
    reference = expansion_reference(SHOP, "100", BUYER)
    extra = order(102, variant=92, size=2,
                  note_attributes=[{"name": "mab_classroom_expansion", "value": reference}])
    assert (await paid(api, extra)).json()["seat_capacity"] == 5
    assert (await paid(api, order(105, variant=94, size=4, price="25.00"))).status_code == 200
    corporate_key = await activate(api, sent[2][2], 1)
    low = await activate(api, code, 1)
    high = await activate(api, code, 5)
    receipt = refund(102, 900, 2)
    results = await asyncio.gather(*(event(api, "refunds-create", "refunds/create", receipt) for _ in range(6)))
    assert all(r.json()["status"] == "revoked" for r in results), [r.text for r in results]
    assert (await api.post("/classroom/validate", json={"key": high})).status_code == 401
    assert (await api.post("/classroom/validate", json={"key": low})).json()["capacity"] == 3
    assert (await event(api, "refunds-create", "refunds/create", refund(100, 901, 3))).json()["status"] == "revoked"
    assert (await api.post("/classroom/validate", json={"key": low})).status_code == 401
    assert (await api.post("/classroom/validate", json={"key": corporate_key})).status_code == 200


@pytest.mark.anyio
async def test_education_approval_cannot_be_reused_or_changed(setup):
    api, db, sent, _ = setup
    source = order()
    token = source["note_attributes"][0]
    assert (await paid(api, {**source, "note_attributes": []})).status_code == 409
    assert (await paid(api, {**source, "email": "other@example.org"})).status_code == 409
    assert (await paid(api, source)).status_code == 200
    assert (await paid(api, order(110, note_attributes=[token]))).status_code == 409
    assert (await paid(api, order(110, size=4, note_attributes=[token]))).status_code == 409
    assert len(sent) == 1


@pytest.mark.anyio
async def test_corporate_purchase_expansion_refund_and_seat_reuse_end_to_end(setup):
    api, db, sent, _ = setup
    order_id = 201
    purchase = order(order_id, variant=94, size=4, price="25.00")
    # No school approval, no subscription, and no license for unpaid or discounted orders.
    assert not purchase["note_attributes"]
    assert (await paid(api, {**purchase, "financial_status": "pending"})).json()["status"] == "ignored"
    assert (await paid(api, order(order_id, variant=94, size=4, price="21.00"))).status_code == 409
    assert (await event(api, "orders-paid", "orders/paid", purchase, signed=False)).status_code == 401
    assert not sent
    results = await asyncio.gather(*(paid(api, purchase) for _ in range(5)))
    assert any(r.json().get("status") == "delivered" for r in results)
    assert (await paid(api, purchase)).json()["status"] == "already_delivered"
    assert len(sent) == 1
    _, _, code, purchased, capacity, expiry = sent[0]
    assert (purchased, capacity, expiry) == (4, 4, None)
    assert await db.licenses.count_documents({}) == 1
    keys = [await activate(api, code, seat) for seat in range(1, 5)]
    duplicate = (await api.post("/classroom/challenge", json={"code": code, "seat": 2})).json()["key"]
    assert (await api.post("/classroom/activate", json={"code": code, "key": duplicate})).status_code == 409
    assert (await api.post("/classroom/challenge", json={"code": code, "seat": 5})).status_code == 401
    assert (await api.post("/classroom/release", json={"key": keys[1]})).status_code == 200
    replacement = await activate(api, code, 2)
    assert (await api.post("/classroom/validate", json={"key": keys[1]})).status_code == 401
    assert (await api.post("/classroom/validate", json={"key": replacement})).status_code == 200
    reference = expansion_reference(SHOP, str(order_id), BUYER)
    expansion = order(202, variant=95, size=2, price="25.00", note_attributes=[
        {"name": "mab_classroom_expansion", "value": reference},
    ])
    assert (await paid(api, {**expansion, "note_attributes": []})).status_code == 409
    assert (await paid(api, {**expansion, "email": "wrong@example.org"})).status_code == 409
    assert (await paid(api, expansion)).json()["seat_capacity"] == 6
    assert (await paid(api, expansion)).json()["status"] == "already_delivered"
    assert len(sent) == 2 and sent[1][2:] == (None, 2, 6, None)
    high = await activate(api, code, 6)
    pilot = await issue_classroom_license(db.licenses, "unrelated-education-pilot", 2,
        pilot_expires_at=datetime.now(timezone.utc) + timedelta(days=30))
    pilot_key = await activate(api, pilot, 1)
    receipt = refund(202, 920, 2, cents=2500)
    for _ in range(2):
        assert (await event(api, "refunds-create", "refunds/create", receipt)).json()["status"] == "revoked"
    assert (await api.post("/classroom/validate", json={"key": high})).status_code == 401
    assert (await api.post("/classroom/validate", json={"key": keys[0]})).json()["capacity"] == 4
    assert (await api.post("/classroom/validate", json={"key": replacement})).status_code == 200
    assert (await event(api, "refunds-create", "refunds/create", refund(order_id, 921, 4, cents=2500))).json()["status"] == "revoked"
    for key in (keys[0], replacement, keys[2], keys[3]):
        assert (await api.post("/classroom/validate", json={"key": key})).status_code == 401
    assert (await api.post("/classroom/validate", json={"key": pilot_key})).status_code == 200
    assert (await api.post("/classroom/challenge", json={"code": code, "seat": 1})).status_code == 401


@pytest.mark.anyio
async def test_four_seat_bundle_enforces_price_capacity_and_refunds(setup):
    api, db, sent, _ = setup
    for seats in (1, 2, 3):
        assert (await paid(api, order(301, variant=94, size=seats, price="25.00"))).status_code == 409
    for price in ("25.00", "75.00", "99.99"):
        assert (await paid(api, order(301, variant=96, size=1, price=price))).status_code == 409
    assert (await paid(api, order(301, variant=96, size=2501, price="100.00"))).status_code == 409
    assert not sent
    purchase = order(301, variant=96, size=2, price="100.00")
    assert (await paid(api, purchase)).json()["seat_capacity"] == 8
    assert (await paid(api, purchase)).json()["status"] == "already_delivered"
    code = sent[0][2]
    assert sent[0][3:] == (8, 8, None)
    assert (await db.orders.find_one({"_id": purchase_key("shopify:" + SHOP, "301")}))["purchase"]["seats_per_item"] == 4
    stable = await activate(api, code, 1)
    highest = await activate(api, code, 8)
    assert (await api.post("/classroom/challenge", json={"code": code, "seat": 9})).status_code == 401
    # One refunded Shopify item means four seats, not one. A partial monetary refund must not revoke seats.
    assert (await event(api, "refunds-create", "refunds/create", refund(301, 930, 1, cents=2500))).json()["status"] == "review_required"
    assert (await api.post("/classroom/validate", json={"key": highest})).status_code == 200
    receipt = refund(301, 931, 1, cents=10000)
    for _ in range(2):
        assert (await event(api, "refunds-create", "refunds/create", receipt)).json()["status"] == "revoked"
    assert (await api.post("/classroom/validate", json={"key": highest})).status_code == 401
    assert (await api.post("/classroom/validate", json={"key": stable})).json()["capacity"] == 4
    assert (await event(api, "refunds-create", "refunds/create", refund(301, 932, 1, cents=10000))).json()["status"] == "revoked"
    assert (await api.post("/classroom/validate", json={"key": stable})).status_code == 401


@pytest.mark.anyio
async def test_corporate_bundle_expansion_retains_same_license(setup):
    api, db, sent, _ = setup
    assert (await paid(api, order(401, variant=96, size=1, price="100.00"))).json()["seat_capacity"] == 4
    code = sent[0][2]
    assert sent[0][3:] == (4, 4, None)
    ref = expansion_reference(SHOP, "401", BUYER)
    extra = order(402, variant=95, size=1, price="25.00", note_attributes=[
        {"name": "mab_classroom_expansion", "value": ref},
    ])
    assert (await paid(api, extra)).json()["seat_capacity"] == 5
    assert sent[1][2:] == (None, 1, 5, None)
    await activate(api, code, 5)
    assert await db.licenses.count_documents({}) == 1
