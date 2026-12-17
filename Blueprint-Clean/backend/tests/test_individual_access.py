import asyncio
import json
import os
from uuid import uuid4

import pytest
from bson import ObjectId
from mongomock_motor import AsyncMongoMockClient
from motor.motor_asyncio import AsyncIOMotorClient

import server
from activation_codes import issue_shopify_activation_code
from cryptography.fernet import Fernet
from individual_access import (
    individual_order_lines, record_grant, record_refund, record_shopify_individual_refund,
    remember_legacy_projection, remember_shopify_order, resolve_individual_access,
)
from individual_reconcile import reconcile


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def setup(monkeypatch):
    uri = os.getenv("MAB_TEST_CLASSROOM_MONGO")
    client = AsyncIOMotorClient(uri) if uri else AsyncMongoMockClient()
    db = client["individual_test_" + uuid4().hex]
    monkeypatch.setattr(server, "users_collection", db.users)
    monkeypatch.setattr(server, "activation_codes_collection", db.activation_codes)
    monkeypatch.setattr(server, "payment_transactions_collection", db.payment_transactions)
    monkeypatch.setattr(server, "activation_codes_collection", db.activation_codes)
    monkeypatch.setattr(server, "shopify_order_states_collection", db.shopify_order_states)
    monkeypatch.setenv("STRIPE_WEBHOOK_SECRET", "fixture-secret")
    monkeypatch.setenv("MAB_ACTIVATION_ENCRYPTION_KEY", Fernet.generate_key().decode())
    def verify_fixture(**kwargs):
        assert kwargs['secret'] == 'fixture-secret' and kwargs['sig_header'] == 'fixture-signature'
        return json.loads(kwargs['payload'])
    monkeypatch.setattr(server.stripe.Webhook, 'construct_event', verify_fixture)
    owner = ObjectId()
    await db.users.insert_one({"_id": owner, "email": "fixture@example.com", "username": "fixture",
                             "created_at": "2026-01-01", "entitlements": [], "is_premium": False})
    yield db, owner
    await client.drop_database(db.name)
    client.close()


class Event:
    headers = {"Stripe-Signature": "fixture-signature"}

    def __init__(self, kind, data):
        self.payload = {"type": kind, "data": {"object": data}}

    async def body(self):
        return json.dumps(self.payload).encode()


async def view(owner):
    return await server.get_current_user_info({"user_id": str(owner), "is_premium": True})


@pytest.mark.anyio
async def test_twin_stripe_purchases_full_refunds_and_replayed_events(setup):
    db, owner = setup
    for n in (1, 2):
        await db.payment_transactions.insert_one({
            "session_id": f"cs_{n}", "user_id": str(owner), "product_id": "mab_s1",
            "billing_mode": "payment", "individual_purchase_schema": 1,
        })
        paid = Event("checkout.session.completed", {
            "id": f"cs_{n}", "payment_intent": f"pi_{n}", "status": "complete",
            "payment_status": "paid", "amount_total": 3000, "currency": "usd",
        })
        await asyncio.gather(*(server.stripe_webhook(paid) for _ in range(5)))
        assert (await view(owner)).is_premium
    assert await db.individual_purchases.count_documents({"grant.user_id": str(owner)}) == 2

    def refund(n, amount=3000):
        return Event("charge.refunded", {
            "id": f"ch_{n}", "payment_intent": f"pi_{n}", "amount": 3000,
            "amount_refunded": amount, "refunded": amount == 3000, "paid": True, "currency": "usd",
        })

    await server.stripe_webhook(refund(1, 1000))
    assert await db.individual_purchases.count_documents({"refunds.0": {"$exists": True}}) == 0
    await asyncio.gather(*(server.stripe_webhook(refund(1)) for _ in range(4)))
    assert (await view(owner)).is_premium
    await server.stripe_webhook(refund(2))
    assert not (await view(owner)).is_premium
    assert "mab_s1" not in (await view(owner)).entitlements
    # A later event with missing attribution cannot restore access as a legacy grant.
    await server.stripe_webhook(Event("checkout.session.completed", {
        "id": "cs_2", "status": "complete", "payment_status": "paid", "currency": "usd",
    }))
    assert not (await view(owner)).is_premium


@pytest.mark.anyio
async def test_refund_before_grant_does_not_restore_entitlement(setup):
    db, owner = setup
    ledger = db.individual_purchases
    await record_refund(ledger, "stripe", "pi_early", "ch_early", 3000)
    await remember_legacy_projection(db.users, str(owner))
    assert await record_grant(ledger, "stripe", "pi_early", str(owner), "cs_early", 3000)
    assert not await record_grant(ledger, "stripe", "pi_early", str(ObjectId()), "cs_other", 3000)
    assert not (await view(owner)).is_premium


@pytest.mark.anyio
async def test_full_shopify_line_revokes_only_its_activation_units(setup):
    db, owner = setup
    order = {"currency": "USD", "line_items": [
        {"id": 18, "product_id": "1", "variant_id": "2", "price": "30.00", "quantity": 2},
        {"id": 19, "product_id": "1", "variant_id": "2", "price": "30.00", "quantity": 1},
    ]}
    await remember_shopify_order(db.individual_shopify_orders, "shop", "100",
                                 individual_order_lines(order, "1", "2"))
    codes = []
    for unit in range(1, 4):
        issued = await issue_shopify_activation_code(db.activation_codes, "shop", "100", unit=unit)
        codes.append(issued["code"])
        assert (await server.activate_premium(server.RedeemActivationRequest(code=issued["code"]),
                                             {"user_id": str(owner)}))["success"]
    def receipt(line, quantity, subtotal, number):
        return {"id": number, "refund_line_items": [{"line_item_id": line, "quantity": quantity,
                "subtotal": subtotal}], "transactions": [
                    {"id": number, "kind": "refund", "status": "success", "currency": "USD", "amount": subtotal}]}

    async def apply(payload):
        return await record_shopify_individual_refund(
            db.individual_shopify_orders, db.individual_purchases, "shop", "100", payload,
        )

    assert await apply(receipt(18, 1, "30", 1)) == 0
    assert await apply(receipt(18, 2, "59", 2)) == 0
    assert await apply(receipt(18, 2, "60", 3)) == 2
    assert await apply(receipt(18, 2, "60", 3)) == 2
    assert (await view(owner)).is_premium
    assert await apply(receipt(19, 1, "30", 4)) == 1
    assert not (await view(owner)).is_premium
    with pytest.raises(Exception) as denied:
        await server.activate_premium(server.RedeemActivationRequest(code=codes[-1]), {"user_id": str(owner)})
    assert denied.value.status_code == 409


@pytest.mark.anyio
async def test_historical_reconciliation_preserves_ambiguous_and_independent_access(setup):
    db, owner = setup
    await db.users.update_one({"_id": owner}, {"$set": {"is_premium": True, "entitlements": ["mab_s1"]}})
    await db.activation_codes.insert_many([
        {"code_hash": "known", "product_id": "mab_s1", "status": "redeemed",
         "entitlement_status": "complete", "redeemed_by": str(owner), "shopify_license_key": "shop:123:1"},
        {"code_hash": "unknown", "product_id": "mab_s1", "status": "redeemed",
         "entitlement_status": "complete", "redeemed_by": str(owner)},
    ])
    report = await reconcile(db)
    assert report["shopify_attributed"] == report["ambiguous"] == 1
    assert not await db.individual_purchases.find_one({})
    await reconcile(db, apply=True)
    await record_refund(db.individual_purchases, "shopify", "shop:123:1", "receipt")
    assert (await view(owner)).is_premium
    await db.users.update_one({"_id": owner}, {"$set": {"individual_legacy_access": False},
                                             "$addToSet": {"entitlements": "founder_lifetime"}})
    assert (await view(owner)).is_premium
